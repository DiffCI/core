// SPDX-License-Identifier: MIT
// A package below the repository root with its own package-lock.json installs its own node_modules, so a
// change to what it installs reaches the code that loads those packages, not every test in the repository.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeGitDelta } from "../../src/git/git-diff.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

type Files = Record<string, string>;
function write(dir: string, files: Files) {
  for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
}
const json = (value: unknown) => JSON.stringify(value, null, 2);

const manifest = (engine: string, fields: Record<string, unknown> = {}) => json({
  name: "cli", version: engine, type: "module", scripts: { test: "node --test" },
  dependencies: { engine: `git+https://example.test/engine.git#${engine}`, left: "^1" }, devDependencies: { runner: "^1" }, ...fields,
});
const lock = (engine: string, versions: { inner?: string; runner?: string } = {}) => json({
  name: "cli", version: engine, lockfileVersion: 3,
  packages: {
    "": { name: "cli", version: engine },
    "node_modules/engine": { version: engine },
    "node_modules/left": { version: "1.0.0", dependencies: { inner: "^1" } },
    "node_modules/inner": { version: versions.inner ?? "1.0.0" },
    "node_modules/runner": { version: versions.runner ?? "1.0.0", dev: true },
  },
});
const testOf = (module: string) => `import { value } from "${module}";\nimport test from "node:test";\ntest("t", () => value);\n`;

const base: Files = {
  "package.json": json({ name: "root", type: "module", scripts: { test: "node --test" } }),
  "src/core.js": "export const value = 1;\n",
  "tests/core.test.js": testOf("../src/core.js"),
  "packages/cli/package.json": manifest("1.0.0"),
  "packages/cli/package-lock.json": lock("1.0.0"),
  "packages/cli/src/run.js": `import engine from "engine";\nexport const value = engine;\n`,
  "packages/cli/src/left.js": `import left from "left";\nexport const value = left;\n`,
  "packages/cli/src/plain.js": "export const value = 2;\n",
  "packages/cli/tests/run.test.js": testOf("../src/run.js"),
  "packages/cli/tests/left.test.js": testOf("../src/left.js"),
  "packages/cli/tests/plain.test.js": testOf("../src/plain.js"),
  // Reads the manifest, so a version edit reaches it.
  "tests/version.test.js": `import { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("v", () => JSON.parse(readFileSync("packages/cli/package.json", "utf8")).version);\n`,
};

async function change(head: Files, extra: Files = {}) {
  const dir = join(tmpdir(), `diffci-nested-npm-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  try {
    initGitRepository(dir, { autocrlf: "false" });
    write(dir, { ...base, ...extra });
    const baseSha = commitAll(dir, "base");
    write(dir, head);
    const headSha = commitAll(dir, "head");
    const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) });
    return { reasons: impact.fallbackReasons, tests: impact.affectedTests.map((t) => t.path).sort() };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const release = { "packages/cli/package.json": manifest("1.1.0"), "packages/cli/package-lock.json": lock("1.1.0") };

test("a release that bumps a nested package's version and one pin runs that pin's tests and the manifest's readers", async () => {
  assert.deepEqual(await change(release), { reasons: [], tests: ["packages/cli/tests/run.test.js", "tests/version.test.js"] });
});

test("a nested lockfile change alone selects the tests of what it moved", async () => {
  const result = await change({ "packages/cli/package-lock.json": lock("1.0.0", { inner: "1.0.1" }) });
  assert.deepEqual(result, { reasons: [], tests: ["packages/cli/tests/left.test.js"] });
});

test("a root test that imports the nested package's code is selected with it", async () => {
  const result = await change(release, { "tests/uses-cli.test.js": testOf("../packages/cli/src/run.js") });
  assert.deepEqual(result, { reasons: [], tests: ["packages/cli/tests/run.test.js", "tests/uses-cli.test.js", "tests/version.test.js"] });
});

test("a workflow that names the nested lockfile, and a diffci.json that lists it, are not readers of it", async () => {
  const result = await change(release, {
    ".github/workflows/ci.yml": "name: CI\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          cache: npm\n          cache-dependency-path: packages/cli/package-lock.json\n      - run: npm test\n",
    "diffci.json": json({ inputs: [{ files: ["packages/cli/package-lock.json"], tests: ["tests/version.test.js"] }] }),
    "src/config.js": `import { readFileSync } from "node:fs";\nexport const value = readFileSync("diffci.json", "utf8");\n`,
    "tests/config.test.js": testOf("../src/config.js"),
  });
  assert.deepEqual(result, { reasons: [], tests: ["packages/cli/tests/run.test.js", "tests/version.test.js"] });
});

test("a nested lockfile no test reaches needs no tests, and one it does not model needs them all", async () => {
  const example = { "examples/app/package.json": manifest("1.0.0"), "examples/app/package-lock.json": lock("1.0.0"), "examples/app/server.js": `import engine from "engine";\nengine();\n` };
  for (const head of [lock("1.1.0"), lock("1.0.0", { runner: "1.0.1" })]) {
    assert.deepEqual(await change({ "examples/app/package-lock.json": head }, example), { reasons: [], tests: [] });
  }
  const spawns = await change({ "examples/app/package-lock.json": lock("1.1.0") }, { ...example, "tests/example.test.js": `import { execFileSync } from "node:child_process";\nimport test from "node:test";\ntest("e", () => execFileSync("node", ["examples/app/server.js"]));\n` });
  assert.deepEqual(spawns, { reasons: [], tests: ["tests/example.test.js"] });
  const yarn = await change({ "packages/web/yarn.lock": "# yarn lockfile v1\n\na@1:\n  version \"1.0.1\"\n" }, { "packages/web/yarn.lock": "# yarn lockfile v1\n", "packages/web/a.test.js": testOf("../../src/core.js") });
  assert.deepEqual(yarn.reasons, ["Nested lockfile changed: packages/web/yarn.lock; full validation required"]);
});

for (const [name, head, extra] of [
  ["a development dependency, which can be what runs the tests", { "packages/cli/package-lock.json": lock("1.0.0", { runner: "1.0.1" }) }, {}],
  ["a script edit", { ...release, "packages/cli/package.json": manifest("1.1.0", { scripts: { test: "node --test --test-concurrency=1" } }) }, {}],
  ["a pin the lockfile does not follow", { "packages/cli/package.json": manifest("1.1.0") }, {}],
  ["a local dependency", { "packages/cli/package.json": manifest("1.0.0", { dependencies: { engine: "file:../..", left: "^1" } }), "packages/cli/package-lock.json": lock("1.1.0") }, {}],
  ["a workspace root, which installs for its packages", release, { "package.json": json({ name: "root", type: "module", workspaces: ["packages/*"], scripts: { test: "node --test" } }) }],
  ["a pnpm workspace", release, { "pnpm-workspace.yaml": "packages:\n  - packages/*\n" }],
  ["a second lockfile beside it", release, { "packages/cli/yarn.lock": "# yarn lockfile v1\n" }],
  ["a package's code importing a moved package it does not declare", { "packages/cli/package-lock.json": lock("1.0.0", { inner: "1.0.1" }) }, { "packages/cli/src/inner.js": `import inner from "inner";\nexport const value = inner;\n` }],
] as const) {
  test(`keeps the full suite for ${name}`, async () => {
    const result = await change(head as Files, extra as Files);
    assert.notDeepEqual(result.reasons, [], JSON.stringify(result));
  });
}
