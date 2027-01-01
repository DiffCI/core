// SPDX-License-Identifier: MIT
// Runs real Vitest in throwaway Git repositories and asserts which test files actually ran (JSON reporter),
// not only what the plan said (docs/design/vitest-plugin.md, section 5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { diffciAffected } from "../src/index.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Vitest versions under test: the current one, and the minimum (4.1) when installed as vitest-min. */
const vitestDirs: Array<[string, string]> = [["current", join(packageDir, "node_modules", "vitest")]];
const minDir = join(packageDir, "node_modules", "vitest-min");
if (existsSync(minDir)) vitestDirs.push(["4.1", minDir]);

function ensureBuilt(): void {
  if (!existsSync(join(packageDir, "dist", "src", "index.js"))) {
    execFileSync(process.execPath, [join(packageDir, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], { cwd: packageDir, stdio: "inherit" });
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

interface Repo {
  root: string;
  cleanup(): void;
}

/** A committed repository with two source modules, each with its own test, and the plugin installed by link. */
function makeRepo(vitestDir: string, files: Record<string, string> = {}, config?: string): Repo {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "diffci-vitest-")));
  const base: Record<string, string> = {
    ".gitignore": "node_modules\nreport.json\n",
    "package.json": JSON.stringify({ name: "fixture", private: true, type: "module", devDependencies: { vitest: "^5.0.0" } }, null, 2) + "\n",
    "package-lock.json": JSON.stringify({ name: "fixture", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture" } } }, null, 2) + "\n",
    "src/a.js": "export const a = () => 1;\n",
    "src/b.js": "export const b = () => 2;\n",
    "src/unused.js": "export const unused = () => 3;\n",
    "tests/a.test.js": 'import { test, expect } from "vitest";\nimport { a } from "../src/a.js";\ntest("a", () => expect(a()).toBe(1));\n',
    "tests/b.test.js": 'import { test, expect } from "vitest";\nimport { b } from "../src/b.js";\ntest("b", () => expect(b()).toBe(2));\n',
    "vitest.config.js": config ?? 'import { diffciAffected } from "@diffci.com/vitest";\nexport default { plugins: [diffciAffected()], test: { include: ["tests/**/*.test.js"] } };\n',
    ...files,
  };
  for (const [path, content] of Object.entries(base)) write(root, path, content);
  mkdirSync(join(root, "node_modules", "@diffci.com"), { recursive: true });
  symlinkSync(packageDir, join(root, "node_modules", "@diffci.com", "vitest"), "junction");
  symlinkSync(vitestDir, join(root, "node_modules", "vitest"), "junction");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  git(root, "config", "core.autocrlf", "false");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface RunResult {
  ran: string[];
  output: string;
  status: number | null;
}

function runVitest(repo: Repo, vitestDir: string, env: Record<string, string> = {}): RunResult {
  const report = join(repo.root, "report.json");
  rmSync(report, { force: true });
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env, CI: "1", NO_COLOR: "1" };
  if (!("DIFFCI_AFFECTED" in env)) delete childEnv.DIFFCI_AFFECTED;
  const result = spawnSync(process.execPath, [join(vitestDir, "vitest.mjs"), "run", "--reporter=json", "--reporter=default", `--outputFile.json=${report}`], {
    cwd: repo.root,
    env: childEnv,
    encoding: "utf8",
    timeout: 120_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const ran = existsSync(report)
    ? (JSON.parse(readFileSync(report, "utf8")) as { testResults: Array<{ name: string }> }).testResults
        .map((entry) => entry.name.replace(/\\/g, "/").slice(repo.root.replace(/\\/g, "/").length + 1))
        .sort()
    : [];
  return { ran, output, status: result.status };
}

ensureBuilt();

for (const [label, vitestDir] of vitestDirs) {
  test(`vitest ${label}: without the opt-in, every test runs`, () => {
    const repo = makeRepo(vitestDir);
    try {
      write(repo.root, "src/a.js", "export const a = () => 1; // changed\n");
      const result = runVitest(repo, vitestDir);
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(result.ran, ["tests/a.test.js", "tests/b.test.js"]);
      assert.doesNotMatch(result.output, /\[diffci\]/);
    } finally {
      repo.cleanup();
    }
  });

  test(`vitest ${label}: an uncommitted source change runs only the tests that reach it`, () => {
    const repo = makeRepo(vitestDir);
    try {
      write(repo.root, "src/a.js", "export const a = () => 1; // changed\n");
      const result = runVitest(repo, vitestDir, { DIFFCI_AFFECTED: "1" });
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(result.ran, ["tests/a.test.js"]);
      assert.match(result.output, /\[diffci\] running 1 of 2 test files for this change/);
      assert.match(result.output, /tests\/a\.test\.js: /);
    } finally {
      repo.cleanup();
    }
  });

  test(`vitest ${label}: a fixture read by path selects the test that reads it`, () => {
    const repo = makeRepo(vitestDir, {
      "tests/data/fixtures/data.json": '{"value": 1}\n',
      "tests/data/data.test.js":
        'import { test, expect } from "vitest";\nimport { readFileSync } from "node:fs";\n' +
        'test("data", () => expect(JSON.parse(readFileSync(new URL("./fixtures/data.json", import.meta.url), "utf8")).value).toBeGreaterThan(0));\n',
    });
    try {
      write(repo.root, "tests/data/fixtures/data.json", '{"value": 2}\n');
      const result = runVitest(repo, vitestDir, { DIFFCI_AFFECTED: "1" });
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(result.ran, ["tests/data/data.test.js"], result.output);
    } finally {
      repo.cleanup();
    }
  });

  test(`vitest ${label}: renaming a file that is still imported by its old name beside another edit fails the run`, () => {
    const repo = makeRepo(vitestDir, {
      "src/old.js": "export const old = () => 3;\n",
      "src/c.js": 'import { old } from "./old.js";\nexport const c = () => old();\n',
      "tests/c.test.js": 'import { test, expect } from "vitest";\nimport { c } from "../src/c.js";\ntest("c", () => expect(c()).toBe(3));\n',
    });
    try {
      write(repo.root, "src/a.js", "export const a = () => 1; // changed\n");
      git(repo.root, "mv", "src/old.js", "src/new.js");
      const result = runVitest(repo, vitestDir, { DIFFCI_AFFECTED: "1" });
      assert.ok(result.ran.includes("tests/c.test.js"), result.output);
      assert.equal(result.status, 1, result.output);
    } finally {
      repo.cleanup();
    }
  });

  test(`vitest ${label}: a Vitest config change falls back to every test and says why`, () => {
    const repo = makeRepo(vitestDir);
    try {
      const config = readFileSync(join(repo.root, "vitest.config.js"), "utf8");
      write(repo.root, "vitest.config.js", config.replace("test: { include", "test: { globals: true, include"));
      const result = runVitest(repo, vitestDir, { DIFFCI_AFFECTED: "1" });
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(result.ran, ["tests/a.test.js", "tests/b.test.js"], result.output);
      assert.match(result.output, /\[diffci\] running every test: /);
    } finally {
      repo.cleanup();
    }
  });

  test(`vitest ${label}: a change no test reaches runs nothing and passes`, () => {
    const repo = makeRepo(vitestDir);
    try {
      write(repo.root, "src/unused.js", "export const unused = () => 4;\n");
      const result = runVitest(repo, vitestDir, { DIFFCI_AFFECTED: "1" });
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(result.ran, []);
      assert.match(result.output, /\[diffci\] running 0 of 2 test files for this change/);
    } finally {
      repo.cleanup();
    }
  });

  test(`vitest ${label}: a vi.mock target the test never imports selects that test`, () => {
    const repo = makeRepo(vitestDir, {
      "src/c.js": "export const c = () => 3;\n",
      "tests/mock.test.js":
        'import { test, expect, vi } from "vitest";\nvi.mock("../src/c.js", () => ({ c: () => 30 }));\n' +
        'test("mock", () => expect(1).toBe(1));\n',
    });
    try {
      write(repo.root, "src/c.js", "export const c = () => 4;\n");
      const result = runVitest(repo, vitestDir, { DIFFCI_AFFECTED: "1" });
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(result.ran, ["tests/mock.test.js"], result.output);
    } finally {
      repo.cleanup();
    }
  });
}

test("vitest current: inline projects inherit the root plugin and keep only their own selected files", () => {
  const [, vitestDir] = vitestDirs[0]!;
  const repo = makeRepo(
    vitestDir,
    {
      "packages/one/src/one.js": "export const one = () => 1;\n",
      "packages/one/one.test.js": 'import { test, expect } from "vitest";\nimport { one } from "./src/one.js";\ntest("one", () => expect(one()).toBe(1));\n',
      "packages/two/src/two.js": "export const two = () => 2;\n",
      "packages/two/two.test.js": 'import { test, expect } from "vitest";\nimport { two } from "./src/two.js";\ntest("two", () => expect(two()).toBe(2));\n',
    },
    'import { diffciAffected } from "@diffci.com/vitest";\n' +
      "export default { plugins: [diffciAffected()], test: { projects: [\n" +
      '  { test: { name: "one", include: ["packages/one/**/*.test.js"] } },\n' +
      '  { test: { name: "two", include: ["packages/two/**/*.test.js"] } },\n' +
      "] } };\n",
  );
  try {
    write(repo.root, "packages/two/src/two.js", "export const two = () => 2; // changed\n");
    const result = runVitest(repo, vitestDir, { DIFFCI_AFFECTED: "1" });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(result.ran, ["packages/two/two.test.js"]);
  } finally {
    repo.cleanup();
  }
});

/** A stand-in for the Vitest plugin context, for the cases a real run can't show cheaply. */
function fakeContext(root: string, watch: boolean) {
  const calls: string[] = [];
  const project = {
    name: "",
    config: { root },
    globTestFiles: async () => {
      calls.push("glob");
      return { testFiles: [join(root, "tests/a.test.js")], typecheckTestFiles: [] };
    },
  };
  return { calls, project, context: { vitest: { config: { watch, root } }, project } };
}

test("watch mode leaves Vitest unchanged and says the plugin is inactive", async () => {
  const messages: string[] = [];
  const { project, context } = fakeContext(packageDir, true);
  const original = project.globTestFiles;
  await diffciAffected({ enabled: true, log: (text) => messages.push(text) }).configureVitest(context);
  assert.equal(project.globTestFiles, original);
  assert.match(messages.join("\n"), /watch mode is not supported yet/);
});

test("outside a Git repository every test runs and the reason is printed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-vitest-nogit-"));
  try {
    const messages: string[] = [];
    const { project, context } = fakeContext(dir, false);
    const original = project.globTestFiles;
    await diffciAffected({ enabled: true, log: (text) => messages.push(text) }).configureVitest(context);
    assert.equal(project.globTestFiles, original);
    assert.match(messages.join("\n"), /running every test: the project is not in a Git repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an invalid base runs every test instead of failing the run", async () => {
  const [, vitestDir] = vitestDirs[0]!;
  const repo = makeRepo(vitestDir);
  try {
    const messages: string[] = [];
    const { project, context } = fakeContext(repo.root, false);
    const original = project.globTestFiles;
    await diffciAffected({ enabled: true, base: "no-such-ref", log: (text) => messages.push(text) }).configureVitest(context);
    assert.equal(project.globTestFiles, original);
    assert.match(messages.join("\n"), /running every test: DiffCI could not plan this change/);
  } finally {
    repo.cleanup();
  }
});
