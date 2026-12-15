// SPDX-License-Identifier: MIT
/**
 * Inert configuration files and stylesheet imports (#475, #476, #477).
 *
 * A package `.gitignore`, a custom-named Wrangler config and a stylesheet pulled in by another
 * stylesheet's `@import` each landed in the unknown-file fallback and forced a full run, although
 * none of them runs in a test.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";

function project(extra: Record<string, string>): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "inert-fixture", type: "module", scripts: { test: "mocha", dev: "wrangler dev --config ./openNext/customWorkers/defaultWrangler.jsonc" }, devDependencies: { mocha: "11.7.0" } }),
    // Something in the repository may run a Worker, so Wrangler configs are not inert by default.
    "scripts/proxy.js": "import { getPlatformProxy } from 'wrangler';\nexport const proxy = () => getPlatformProxy();\n",
    "src/math.js": "export const add = (a, b) => a + b;\n",
    "src/layout.js": "import './layout.css';\nexport const layout = () => 'layout';\n",
    "src/layout.css": "@import \"./badge.css\";\nbody { margin: 0; }\n",
    "src/badge.css": ".badge { color: red; }\n",
    "src/RootLayout/globals.css": "@import \"../DocumentView/OpenAPI/method-badge.css\";\n@import 'tailwindcss';\n",
    "src/DocumentView/OpenAPI/method-badge.css": ".method { color: red; }\n",
    "src/RootLayout/RootLayout.tsx": "import './globals.css';\nexport const RootLayout = () => 'root';\n",
    "test/root-layout.test.ts": "import { RootLayout } from '../src/RootLayout/RootLayout.js';\nit('renders', () => RootLayout());\n",
    "src/orphan.css": ".orphan { color: blue; }\n",
    "test/math.test.js": "import { add } from '../src/math.js';\nit('adds', () => add(1, 2));\n",
    "test/layout.test.js": "import { layout } from '../src/layout.js';\nit('lays out', () => layout());\n",
    ...extra,
  };
}

async function planForChange(files: Record<string, string>, changedPath: string, changedContent: string) {
  const root = mkdtempSync(join(tmpdir(), "diffci-inert-"));
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init");
    git("config", "user.name", "Core Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgsign", "false");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    git("add", ".");
    git("commit", "-m", "base");
    const base = git("rev-parse", "HEAD");
    mkdirSync(dirname(join(root, changedPath)), { recursive: true });
    writeFileSync(join(root, changedPath), changedContent);
    git("add", ".");
    git("commit", "-m", `change ${changedPath}`);
    const head = git("rev-parse", "HEAD");
    const plan = (await analyzeCheckout({ repoPath: root, base, head })).plan;
    if (process.env.DBG) console.log(changedPath, JSON.stringify(plan), plan.mode);
    return plan;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a package .gitignore edit runs no test and does not fall back (#475)", async () => {
  const plan = await planForChange(project({ "packages/embed/.gitignore": "dist/\n" }), "packages/embed/.gitignore", "dist/\n/standalone/\n");
  assert.equal(plan.safety.fallbackRequired, false);
  assert.notEqual(plan.mode, "FULL");
  assert.deepEqual(plan.selectedTests, []);
});

test("a custom-named Wrangler config that no test reads runs no test (#477)", async () => {
  const path = "openNext/customWorkers/defaultWrangler.jsonc";
  const plan = await planForChange(project({ [path]: "{ \"name\": \"a\" }\n" }), path, "{ \"name\": \"b\" }\n");
  assert.equal(plan.safety.fallbackRequired, false);
  assert.deepEqual(plan.selectedTests, []);
});

test("a custom-named Wrangler config that a test reads still selects that test (#477)", async () => {
  const path = "openNext/customWorkers/defaultWrangler.jsonc";
  const reader = "import { readFileSync } from 'node:fs';\nit('reads', () => readFileSync('openNext/customWorkers/defaultWrangler.jsonc', 'utf8'));\n";
  const plan = await planForChange(project({ [path]: "{ \"name\": \"a\" }\n", "test/wrangler.test.js": reader }), path, "{ \"name\": \"b\" }\n");
  assert.ok(plan.selectedTests.includes("test/wrangler.test.js"));
});

test("a stylesheet imported by another stylesheet selects the tests reaching the importer (#476)", async () => {
  const plan = await planForChange(project({}), "src/badge.css", ".badge { color: green; }\n");
  assert.equal(plan.safety.fallbackRequired, false);
  assert.deepEqual([...plan.selectedTests].sort(), ["test/layout.test.js"]);
});

test("a stylesheet that nothing imports stays an unknown file (#476)", async () => {
  const plan = await planForChange(project({}), "src/orphan.css", ".orphan { color: red; }\n");
  assert.equal(plan.mode, "FULL");
});

// The generated-import fixture of #411 exercised through the unit-level analyzer.
import { mkdtempSync as mkRoot, readFileSync, readdirSync, statSync } from "node:fs";
import type { GitDelta } from "../../src/git/types.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function generatedFixture(extraTest?: string): string {
  const root = mkRoot(join(tmpdir(), "diffci-gitignore-"));
  write(root, "package.json", JSON.stringify({ name: "fixture", private: true, type: "module", workspaces: ["packages/*"], scripts: { test: "node --test" } }));
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true }, include: ["packages"] }));
  write(root, "packages/cli/.gitignore", "src/generated/\n");
  write(root, "packages/cli/package.json", JSON.stringify({ name: "@fixture/cli", type: "module", scripts: { "test:unit": "node script/generate.ts && node --test" } }));
  write(root, "packages/cli/src/parse.ts", "import { grammar } from './generated/grammar.js';\nexport const parse = () => grammar;\n");
  write(root, "packages/cli/test/parse.test.ts", "import { parse } from '../src/parse.js'; export const tested = parse;\n");
  write(root, "packages/other/package.json", JSON.stringify({ name: "@fixture/other", type: "module" }));
  write(root, "packages/other/src/a.ts", "export const a = 1;\n");
  write(root, "packages/other/test/a.test.ts", "import { a } from '../src/a.js'; export const tested = a;\n");
  if (extraTest) write(root, "packages/other/test/ignore.test.ts", extraTest);
  return root;
}

function readers(root: string) {
  const files = new Set<string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(join(root, dir))) {
      const rel = dir ? `${dir}/${name}` : name;
      if (statSync(join(root, rel)).isDirectory()) walk(rel); else files.add(rel);
    }
  };
  walk("");
  return { repositoryFiles: files as ReadonlySet<string>, readRepositoryFile: (path: string) => readFileSync(join(root, path), "utf8") };
}

function gitignoreDelta(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

test("a package .gitignore edit selects the importers of the files it ignores (#475)", async () => {
  const root = generatedFixture();
  try {
    const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules"] });
    const impact = new ImpactAnalyzer().analyze(gitignoreDelta("packages/cli/.gitignore"), graph, graph.profile, readers(root));
    assert.deepEqual(impact.affectedTests.map((t) => t.path).sort(), ["packages/cli/test/parse.test.ts"]);
    assert.deepEqual(impact.riskSignals.filter((s) => s.reason === "UNKNOWN_FILE"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a .gitignore that a test names still falls back (#475)", async () => {
  const root = generatedFixture("import { readFileSync } from 'node:fs';\nexport const text = readFileSync('packages/cli/.gitignore', 'utf8');\n");
  try {
    const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules"] });
    const impact = new ImpactAnalyzer().analyze(gitignoreDelta("packages/cli/.gitignore"), graph, graph.profile, readers(root));
    assert.ok(impact.riskSignals.some((s) => s.reason === "UNKNOWN_FILE"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a nested stylesheet imported through a relative @import reaches the tests of the TSX that imports its parent (#476)", async () => {
  const plan = await planForChange(project({}), "src/DocumentView/OpenAPI/method-badge.css", ".method { color: green; }\n");
  assert.equal(plan.safety.fallbackRequired, false);
  assert.deepEqual([...plan.selectedTests].sort(), ["test/root-layout.test.ts"]);
});

import { readStyleImports, resolveStyleImport } from "../../src/repo/style-imports.js";

test("readStyleImports reads CSS, Sass and Less statements and skips URLs, comments and builtins", () => {
  const css = "/* @import 'gone.css'; */\n@import url(\"a.css\");\n@import 'b.css' screen;\n@import \"https://x.test/c.css\";\n";
  assert.deepEqual(readStyleImports(css, "a.css").specifiers, ["a.css", "b.css"]);
  const scss = "// @use 'gone';\n@use 'sass:math';\n@use \"./vars\" as v;\n@forward 'mixins';\n@import 'one', 'two';\n";
  assert.deepEqual(readStyleImports(scss, "a.scss").specifiers, ["sass:math", "./vars", "mixins", "one", "two"]);
  assert.equal(readStyleImports("@import \"a#{$x}\";", "a.scss").dynamic, true);
  assert.equal(readStyleImports("@import $path;", "a.scss").dynamic, true);
  assert.equal(readStyleImports("@import 'plain';", "a.scss").dynamic, false);
});

test("resolveStyleImport finds Sass partials and index files and ignores packages", () => {
  const files = new Set(["s/_vars.scss", "s/base/_index.scss", "s/x.css"]);
  const has = (p: string) => files.has(p);
  assert.equal(resolveStyleImport("s/main.scss", "vars", has), "s/_vars.scss");
  assert.equal(resolveStyleImport("s/main.scss", "./base", has), "s/base/_index.scss");
  assert.equal(resolveStyleImport("s/main.scss", "x.css", has), "s/x.css");
  assert.equal(resolveStyleImport("s/main.scss", "sass:math", has), undefined);
  assert.equal(resolveStyleImport("s/main.scss", "tailwindcss", has), undefined);
  assert.equal(resolveStyleImport("s/main.scss", "../../etc/x", has), undefined);
});

test("the graph carries a stylesheet @import as an edge, and leaves an unreached stylesheet out (#476)", async () => {
  const root = mkRoot(join(tmpdir(), "diffci-style-graph-"));
  try {
    write(root, "package.json", JSON.stringify({ name: "f", type: "module" }));
    write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true }, include: ["src"] }));
    write(root, "src/a.js", "import './a.scss';\n");
    write(root, "src/a.scss", "@use 'vars';\n");
    write(root, "src/_vars.scss", "$c: red;\n");
    write(root, "src/orphan.scss", "@use 'vars';\n");
    const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules"] });
    assert.deepEqual(graph.graph.transitiveDependentsOf("src/_vars.scss").sort(), ["src/a.js", "src/a.scss"]);
    assert.deepEqual(graph.graph.transitiveDependentsOf("src/orphan.scss"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a custom-named Wrangler config that a `wrangler test` script names keeps the full run (#477)", async () => {
  const path = "openNext/customWorkers/defaultWrangler.jsonc";
  const files = project({ [path]: "{ \"name\": \"a\" }\n", "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "mocha", unit: `wrangler test --config ./${path}` }, devDependencies: { mocha: "11.7.0" } }) });
  const plan = await planForChange(files, path, "{ \"name\": \"b\" }\n");
  assert.equal(plan.mode, "FULL");
});

import { classifyRepositoryProject } from "../../src/repo/graph.js";

function plainJs(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "plain", type: "module", scripts: { test: "node --test" } }),
    "src/a.js": "export const a = 1;\n",
    "src/b.js": "export const b = 2;\n",
    "test/a.test.js": "import { a } from '../src/a.js';\nexport const t = a;\n",
    "test/b.test.js": "import { b } from '../src/b.js';\nexport const t = b;\n",
    "test/c.test.mjs": "export const c = 3;\n",
    ...extra,
  };
}

test("a plain JavaScript project with a package.json and no tsconfig is eligible and narrows (#478)", async () => {
  const plan = await planForChange(plainJs(), "src/a.js", "export const a = 10;\n");
  assert.equal(plan.mode, "SELECTIVE");
  assert.deepEqual([...plan.selectedTests].sort(), ["test/a.test.js"]);
});

test("a plain JavaScript project still refuses what it cannot model (#478)", () => {
  const root = mkRoot(join(tmpdir(), "diffci-plainjs-"));
  try {
    write(root, "a.js", "export const a = 1;\n");
    assert.equal(classifyRepositoryProject(root).capable, false, "no package.json");
    write(root, "package.json", "{}");
    assert.equal(classifyRepositoryProject(root).capable, true);
    rmSync(join(root, "a.js"));
    write(root, "a.ts", "export const a = 1;\n");
    assert.equal(classifyRepositoryProject(root).capable, false, "TypeScript alone needs its tsconfig");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a script that names a bumped CLI and no test reaches still falls back (#478)", async () => {
  const files = plainJs({
    "package.json": JSON.stringify({ name: "plain", type: "module", scripts: { test: "node --test" }, devDependencies: { "@acme/cli": "^1" } }),
    "package-lock.json": JSON.stringify({ name: "plain", lockfileVersion: 3, packages: { "": { devDependencies: { "@acme/cli": "^1" } }, "node_modules/@acme/cli": { version: "1.0.0", bin: { acme: "bin/acme.js" } } } }),
    "scripts/bump.mjs": "export default '@acme/cli';\n",
    ".github/workflows/bump.yml": "on: schedule\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/bump.mjs\n",
  });
  const plan = await planForChange(files, "package.json", JSON.stringify({ name: "plain", type: "module", scripts: { test: "node --test" }, devDependencies: { "@acme/cli": "^1.1.0" } }));
  assert.equal(plan.mode, "FULL");
});
