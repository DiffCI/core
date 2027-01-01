// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { analyzeGitDelta } from "../../src/git/git-diff.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import type { ImpactResult } from "../../src/repo/impact-types.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

// The CI replay's one miss (DiffCI.com dc-263c534de5d9): a commit added a script with a shell call, and
// a test that lists every file under scripts/ failed. Nothing imports the new script, so the graph
// selected nothing for it.
const base = {
  "package.json": JSON.stringify({ name: "f", type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "1" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler" }, include: ["src", "scripts", "tests"] }),
  "src/other.ts": "export const other = 1;\n",
  "scripts/build.ts": "export const build = () => 1;\n",
  "scripts/data.json": "{\"version\": 1}\n",
  "tests/other.test.ts": "import { other } from '../src/other';\nexport { other };\n",
  "tests/scripts/shell-invariant.test.ts": [
    "import { readdirSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "for (const name of readdirSync(join(process.cwd(), 'scripts'))) {",
    "  if (readFileSync(join('scripts', name), 'utf8').includes('execSync(')) throw new Error(name);",
    "}",
    "",
  ].join("\n"),
  "tests/scripts/only-walk.test.ts": [
    "import { readdirSync } from 'node:fs';",
    // This literal is intentionally outside the walk. Before #369, seeing one `readdirSync` made the
    // FILE_REFERENCE fallback treat every other path in this test as another walked directory.
    "const documentationExample = 'src';",
    "for (const name of readdirSync('scripts')) void name;",
    "",
  ].join("\n"),
  "tests/scripts/types-only.test.ts": [
    "import { readdirSync } from 'node:fs';",
    "for (const name of readdirSync('scripts').filter((name) => name.endsWith('.ts'))) void name;",
    "",
  ].join("\n"),
  "tests/scripts/glob-only.test.ts": [
    "import { globSync } from 'node:fs';",
    "for (const name of globSync('scripts/**/*.ts')) void name;",
    "",
  ].join("\n"),
  // Core's repo-agnostic-engine test: the walk's argument is a variable; the directories are an array.
  "tests/engine/variable-walk.test.ts": [
    "import { readdirSync, readFileSync, statSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const DIRECTORIES = ['src'];",
    "function filesUnder(dir: string): string[] {",
    "  const found: string[] = [];",
    "  const walk = (current: string): void => {",
    "    for (const entry of readdirSync(current)) { const full = join(current, entry); if (statSync(full).isDirectory()) walk(full); else found.push(full); }",
    "  };",
    "  walk(dir);",
    "  return found;",
    "}",
    "for (const dir of DIRECTORIES) for (const file of filesUnder(dir)) readFileSync(file, 'utf8');",
    "",
  ].join("\n"),
  "tests/scripts/build-text.test.ts": "import { readFileSync } from 'node:fs';\nreadFileSync('scripts/build.ts', 'utf8');\n",
};

/** Commits `base`, then `head`, and analyses the delta like analyzeCheckout. */
async function analyzeChange(head: Record<string, string>, files: Record<string, string> = base): Promise<ImpactResult> {
  const dir = join(tmpdir(), `diffci-walkers-${randomUUID()}`);
  const write = (entries: Record<string, string>) => {
    for (const [path, content] of Object.entries(entries)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  };
  try {
    mkdirSync(dir, { recursive: true });
    initGitRepository(dir, { autocrlf: "false" });
    write(files);
    const baseSha = commitAll(dir, "base");
    write(head);
    const headSha = commitAll(dir, "head");
    const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    return new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const selected = (impact: ImpactResult) => impact.affectedTests.map((test) => test.path).sort();

describe("tests that walk a directory", () => {
  it("are selected when a code file is added under the directory they list", async () => {
    const impact = await analyzeChange({ "scripts/ci-reproduction.ts": "import { execSync } from 'node:child_process';\nexecSync('true');\n" });
    assert.deepEqual(impact.fallbackReasons, []);
    assert.ok(selected(impact).includes("tests/scripts/shell-invariant.test.ts"));
  });

  it("are selected when a code file under that directory changes", async () => {
    const impact = await analyzeChange({ "scripts/build.ts": "export const build = () => 2;\n" });
    assert.ok(selected(impact).includes("tests/scripts/shell-invariant.test.ts"));
  });

  it("are not selected for a change outside the directory they list", async () => {
    const impact = await analyzeChange({ "src/other.ts": "export const other = 2;\n" });
    assert.ok(selected(impact).includes("tests/other.test.ts"));
    assert.deepEqual(selected(impact).filter((test) => test.startsWith("tests/scripts/")), []);
  });

  it("are selected when a walk over a variable visits a directory the test names elsewhere", async () => {
    const inside = await analyzeChange({ "src/other.ts": "export const other = 2;\n" });
    assert.ok(selected(inside).includes("tests/engine/variable-walk.test.ts"), JSON.stringify(selected(inside)));
    const outside = await analyzeChange({ "scripts/build.ts": "export const build = () => 2;\n" });
    assert.ok(!selected(outside).includes("tests/engine/variable-walk.test.ts"), JSON.stringify(selected(outside)));
  });

  it("does not let an unrelated literal elsewhere in a directory test leak into the walk", async () => {
    const impact = await analyzeChange({ "src/other.ts": "export const other = 2;\n" });
    assert.ok(!selected(impact).includes("tests/scripts/only-walk.test.ts"));
  });

  it("honours static suffix and glob filters on a listed directory", async () => {
    const impact = await analyzeChange({ "scripts/data.json": "{\"version\": 2}\n" });
    assert.ok(selected(impact).includes("tests/scripts/shell-invariant.test.ts"));
    assert.ok(selected(impact).includes("tests/scripts/only-walk.test.ts"));
    assert.ok(!selected(impact).includes("tests/scripts/types-only.test.ts"));
    assert.ok(!selected(impact).includes("tests/scripts/glob-only.test.ts"));
  });
});

const helperFiles = {
  "package.json": base["package.json"],
  "tsconfig.json": base["tsconfig.json"],
  "src/entry.ts": "export const entry = 1;\n",
  "scripts/src/entry.ts": "export const entry = 1;\n",
  "scripts/scan.mjs": [
    "import { readdirSync } from 'node:fs';",
    "import { dirname, join, resolve } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');",
    "function collect(dir) {",
    "  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {",
    "    const file = join(dir, entry.name);",
    "    return entry.isDirectory() ? collect(file) : file;",
    "  });",
    "}",
    "export const names = () => collect(join(root, 'src'));",
  ].join("\n"),
  "scripts/bridge.mjs": "export { names } from './scan.mjs';\n",
  "scripts/program.mjs": "import { readdirSync } from 'node:fs';\nreaddirSync('src');\n",
  "scripts/url.mjs": "import { readdirSync } from 'node:fs';\nreaddirSync(new URL('../src/', import.meta.url)).filter(name => name.endsWith('.ts'));\n",
  "scripts/library.mjs": [
    "import { readdirSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "export const scan = (root) => readdirSync(join(root, 'src'));",
    "export const fromCaller = () => readdirSync(join(process.cwd(), 'src'));",
  ].join("\n"),
  "scripts/whole-repo.mjs": "import { readdirSync } from 'node:fs';\nreaddirSync(new URL('../', import.meta.url));\n",
  "tests/import-helper.test.ts": "import { names } from '../scripts/bridge.mjs';\nnames();\n",
  "tests/direct.test.ts": "import '../src/entry';\n",
  "tests/exec-helper.test.ts": "import { execFileSync } from 'node:child_process';\nexecFileSync(process.execPath, ['scripts/program.mjs']);\n",
  "tests/library.test.ts": "import { scan, fromCaller } from '../scripts/library.mjs';\nscan('/tmp');\nfromCaller();\n",
  "tests/url.test.ts": "import '../scripts/url.mjs';\n",
  "tests/whole-repo.test.ts": "import '../scripts/whole-repo.mjs';\n",
};

describe("directory listings in test helpers (#547)", () => {
  it("adds the tests that import or execute a helper listing a changed source directory", async () => {
    const impact = await analyzeChange({ "src/entry.ts": "export const entry = 2;\n" }, helperFiles);
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(selected(impact), ["tests/direct.test.ts", "tests/exec-helper.test.ts", "tests/import-helper.test.ts", "tests/url.test.ts"]);
  });

  it("keeps an anchored listing scoped to its named directory", async () => {
    const impact = await analyzeChange({ "scripts/src/entry.ts": "export const entry = 2;\n" }, helperFiles);
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(selected(impact), []);
  });

  it("honours a helper's suffix filter when a file is added", async () => {
    const impact = await analyzeChange({ "src/added.js": "export const added = true;\n" }, helperFiles);
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(selected(impact), ["tests/exec-helper.test.ts", "tests/import-helper.test.ts"]);
  });

  it("respects an exclusive reader declaration without removing direct importers", async () => {
    const files = {
      ...helperFiles,
      "tests/declared.test.ts": "export const declared = true;\n",
      "diffci.json": JSON.stringify({ inputs: [{
        files: ["src/entry.ts"], tests: ["tests/declared.test.ts"], exclusive: true, because: "Declared reader of this entry as data",
      }] }),
    };
    const impact = await analyzeChange({ "src/entry.ts": "export const entry = 2;\n" }, files);
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(selected(impact), ["tests/declared.test.ts", "tests/direct.test.ts"]);
  });
});

describe("directories a test helper names through variables, loops and glob options (#547)", () => {
  const anchored = [
    "import { globSync, readdirSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "const root = join(dirname(fileURLToPath(import.meta.url)), '..');",
    "const collect = (dir) => readdirSync(dir);",
  ].join("\n");
  const listsSource: Record<string, string> = {
    "stored-array": "const DIRS = [join(root, 'lib'), join(root, 'src')];\nexport const run = () => DIRS.flatMap(dir => readdirSync(dir));",
    "inline-array": "export function run() { for (const dir of [join(root, 'src')]) readdirSync(dir); }",
    "literal-names": "export function run() { for (const name of ['lib', 'src']) readdirSync(join(root, name)); }",
    "frozen-names": "const NAMES = ['lib', 'src'] as const;\nexport function run() { NAMES.forEach((name) => { const dir = join(root, name); readdirSync(dir); }); }",
    "walker-callback": "export const run = () => [join(root, 'src')].flatMap(collect);",
    "local-const": "export function run() { const dir = join(root, 'src'); return collect(dir); }",
    "glob-cwd": "export const run = () => globSync('**/*.ts', { cwd: join(root, 'src') });",
    "glob-cwd-shorthand": "export function run() { const cwd = join(root, 'src'); return globSync(['*.ts', '!*.d.ts'], { cwd }); }",
  };
  const listsNothingKnown: Record<string, string> = {
    "other-directories": "export function run() { for (const name of ['lib', 'docs']) readdirSync(join(root, name)); }",
    "unused-directory": "export const SOURCE = [join(root, 'src')];\nexport function run() { for (const name of ['lib']) readdirSync(join(root, name)); }",
    "caller-root": "export function run(base) { for (const name of ['src']) readdirSync(join(base, name)); }",
    "shadowed": "const dir = join(root, 'src');\nexport const run = (dir) => readdirSync(dir);\nexport const kept = dir;",
    "reassigned": "export function run(next) { let dir = join(root, 'src'); dir = next; return readdirSync(dir); }",
    "self-reference": "export function run() { const dir = join(dir, 'src'); return readdirSync(dir); }",
    "glob-other-cwd": "export const run = () => globSync('src/**/*.ts', { cwd: join(root, 'lib') });",
    "glob-root-cwd": "export const run = () => globSync('**/*.ts', { cwd: root });",
    "glob-excluded": "export const run = () => globSync(['lib/**', '!src/**'], { cwd: root });",
  };
  const files: Record<string, string> = {
    "package.json": base["package.json"],
    "tsconfig.json": base["tsconfig.json"],
    "src/entry.ts": "export const entry = 1;\n",
    "lib/other.ts": "export const other = 1;\n",
  };
  for (const [name, body] of Object.entries({ ...listsSource, ...listsNothingKnown })) {
    files[`scripts/${name}.ts`] = `${anchored}\n${body}\n`;
    files[`tests/${name}.test.ts`] = `import { run } from '../scripts/${name}';\nrun();\n`;
  }

  it("selects each test whose helper lists the changed directory, and no other", async () => {
    const impact = await analyzeChange({ "src/entry.ts": "export const entry = 2;\n" }, files);
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(selected(impact), Object.keys(listsSource).map((name) => `tests/${name}.test.ts`).sort());
  });
});

// Rowboat's kit.test.ts and theme.test.ts: source rules that read every file below the test's own directory.
// Nothing imports them and the directory is never written as a literal, so 12 of 25 self-inflicted red agent
// PRs in one count (2027-01-01) failed on a test DiffCI would have skipped.
describe("tests that walk a directory computed from their own path", () => {
  const sources = (root: string) => [
    "import { readdirSync, readFileSync, statSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    `const SRC = ${root};`,
    "function sources(dir: string): string[] {",
    "  return readdirSync(dir).flatMap((name) => {",
    "    const path = join(dir, name);",
    "    if (statSync(path).isDirectory()) return sources(path);",
    "    return /\\.tsx?$/.test(name) ? [path] : [];",
    "  });",
    "}",
    "for (const file of sources(SRC)) readFileSync(file, 'utf8');",
    "",
  ].join("\n");
  const files = {
    "package.json": base["package.json"],
    "tsconfig.json": base["tsconfig.json"],
    "app/src/components/panel.ts": "export const panel = 1;\n",
    "app/src/components/panel.test.ts": "import { panel } from './panel';\npanel;\n",
    "app/src/kit.test.ts": sources("__dirname"),
    "app/src/meta.test.ts": sources("import.meta.dirname"),
    "app/test/parent.test.ts": sources("join(dirname(fileURLToPath(import.meta.url)), '..', 'src')"),
    "app/src/comment.test.ts": "import { readdirSync } from 'node:fs';\n// readdirSync(__dirname)\nreaddirSync(process.env.DIR!);\n",
    "app/src/temp.test.ts": "import { mkdtempSync, readdirSync } from 'node:fs';\nconst dir = mkdtempSync('x');\nreaddirSync(dir);\n",
    "server/main.ts": "export const main = 1;\n",
    "server/main.test.ts": "import { main } from './main';\nmain;\n",
  };
  const rules = ["app/src/kit.test.ts", "app/src/meta.test.ts", "app/test/parent.test.ts"];

  it("are selected when a file below it changes or is added", async () => {
    const edited = await analyzeChange({ "app/src/components/panel.ts": "export const panel = 2;\n" }, files);
    assert.deepEqual(edited.fallbackReasons, []);
    assert.deepEqual(selected(edited), ["app/src/components/panel.test.ts", ...rules]);
    const added = await analyzeChange({ "app/src/components/extra.ts": "export const extra = 1;\n" }, files);
    assert.deepEqual(selected(added), rules);
  });

  it("are not selected for a change elsewhere", async () => {
    const impact = await analyzeChange({ "server/main.ts": "export const main = 2;\n" }, files);
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(selected(impact), ["server/main.test.ts"]);
  });
});
