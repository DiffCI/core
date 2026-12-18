// SPDX-License-Identifier: MIT
// DiffCI/core#363 finding 3: tests that run a source entry point in a child Node process depend on it.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { GitDelta } from "../../src/git/types.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { spawnedEntries } from "../../src/repo/spawned-entries.js";

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-spawned-entries-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function delta(path: string, changeType: "modified" | "added" = "modified"): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType }], directories: [],
    summary: { total: 1, added: changeType === "added" ? 1 : 0, modified: changeType === "modified" ? 1 : 0, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

const fixture = (tests: Record<string, string>) => ({
  "package.json": JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", noEmit: true, allowImportingTsExtensions: true }, include: ["src", "test", "plugins"] }),
  "src/migrate-main.ts": "import { migrate } from './migrate.ts';\nmigrate();\n",
  "src/migrate.ts": "export function migrate() { return 1; }\n",
  "src/index.ts": "import { serve } from './server.ts';\nserve();\n",
  "src/server.ts": "export function serve() { return 2; }\n",
  "src/unrelated.ts": "export const unrelated = 3;\n",
  "src/client/cli.ts": "import { verify } from './verify.ts';\nverify();\n",
  "src/client/verify.ts": "export function verify() { return 4; }\n",
  "plugins/portal/src/index.ts": "import { portal } from './portal.ts';\nportal();\n",
  "plugins/portal/src/portal.ts": "export function portal() { return 5; }\n",
  "test/plain.test.ts": "import { unrelated } from '../src/unrelated.ts';\nunrelated;\n",
  ...tests,
});

async function analyse(files: Record<string, string>, changed: string) {
  const root = repo(files);
  try {
    const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules"] });
    const impact = new ImpactAnalyzer().analyze(delta(changed), graph, graph.profile);
    return { graph, impact, tests: impact.affectedTests.map((test) => test.path).sort() };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("spawned Node entry points", () => {
  it("a literal entry path relative to the working directory is a runtime edge", async () => {
    const files = fixture({
      "test/pre-baseline-refusal.test.ts": "import { execFile } from 'node:child_process';\nexecFile(process.execPath, ['src/migrate-main.ts'], () => {});\n",
      "test/web-ui.test.ts": "import { spawn } from 'node:child_process';\nspawn(process.execPath, ['--experimental-strip-types', 'src/index.ts']);\n",
    });
    const migrate = await analyse(files, "src/migrate.ts");
    assert.ok(migrate.graph.graph.edges.some((edge) => edge.from === "test/pre-baseline-refusal.test.ts" && edge.to === "src/migrate-main.ts" && edge.kind === "spawn"));
    assert.deepEqual(migrate.tests, ["test/pre-baseline-refusal.test.ts"]);
    const server = await analyse(files, "src/server.ts");
    assert.deepEqual(server.tests, ["test/web-ui.test.ts"]);
    const unrelated = await analyse(files, "src/unrelated.ts");
    assert.deepEqual(unrelated.tests, ["test/plain.test.ts"]);
  });

  it("an -e script's literal import resolves against a literal cwd", async () => {
    const files = fixture({
      "test/secret-schema-drift.test.ts": [
        "import { spawnSync } from 'node:child_process';",
        "spawnSync(process.execPath, ['-e', \"await import('./src/index.ts')\"], { cwd: 'plugins/portal' });",
        "",
      ].join("\n"),
    });
    assert.deepEqual((await analyse(files, "plugins/portal/src/portal.ts")).tests, ["test/secret-schema-drift.test.ts"]);
    // Resolved in plugins/portal, not the repository root's src/index.ts.
    assert.deepEqual((await analyse(files, "src/server.ts")).tests, []);
  });

  it("follows a const chain built with join over import.meta.url (DiffCI/core#432)", async () => {
    const files = fixture({
      "test/client/verify-changed.test.ts": [
        "import { spawnSync } from 'node:child_process';",
        "import { dirname, join } from 'node:path';",
        "import { fileURLToPath } from 'node:url';",
        "const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');",
        "const CLI = join(ROOT, 'src', 'client', 'cli.ts');",
        "export function run(args: string[]) {",
        "  return spawnSync(process.execPath, ['--import', 'tsx', CLI, 'verify', ...args], { encoding: 'utf8' });",
        "}",
        "run(['--paths', process.argv[2] ?? '']);",
        "",
      ].join("\n"),
    });
    const { tests, impact } = await analyse(files, "src/client/verify.ts");
    assert.deepEqual(tests, ["test/client/verify-changed.test.ts"]);
    assert.deepEqual(impact.fallbackReasons, []);
  });

  it("fails closed when the entry point cannot be resolved", async () => {
    const files = fixture({
      "test/dynamic.test.ts": "import { spawnSync } from 'node:child_process';\nconst entry = process.env.ENTRY!;\nspawnSync(process.execPath, [entry]);\n",
      "test/missing.test.ts": "import { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['dist/cli.js']);\n",
      "test/git.test.ts": "import { spawnSync } from 'node:child_process';\nconst args = process.argv.slice(2);\nspawnSync('git', args);\n",
    });
    const { tests, graph } = await analyse(files, "src/unrelated.ts");
    assert.deepEqual(tests, ["test/dynamic.test.ts", "test/missing.test.ts", "test/plain.test.ts"]);
    assert.ok(graph.unresolved.some((ref) => ref.importer === "test/dynamic.test.ts" && ref.computed));
    assert.ok(!graph.unresolved.some((ref) => ref.importer === "test/git.test.ts"));
  });
});

describe("spawnedEntries", () => {
  const defaults = ["", "test"];
  it("reads node options up to the entry point", () => {
    const { targets, unresolved } = spawnedEntries("spawnSync(process.execPath, ['--import', 'tsx', '--no-warnings', 'src/a.ts', 'x.json']);\n", "test/a.test.ts", defaults);
    assert.deepEqual(unresolved, []);
    assert.deepEqual(targets.map((target) => [target.paths, target.required]), [[["src/a.ts", "test/src/a.ts"], true]]);
  });

  it("reads npx tsx, exec command lines and fork", () => {
    assert.deepEqual(spawnedEntries("spawn('npx', ['tsx', 'src/b.ts']);\n", "a.test.ts", [""]).targets.map((t) => t.paths), [["src/b.ts"]]);
    assert.deepEqual(spawnedEntries("execSync(`node scripts/c.mjs --flag`);\n", "a.test.ts", [""]).targets.map((t) => t.paths), [["scripts/c.mjs"]]);
    assert.deepEqual(spawnedEntries("fork(new URL('../src/d.ts', import.meta.url));\n", "test/a.test.ts", [""]).targets.map((t) => t.paths), [["src/d.ts"]]);
  });

  it("follows a local const root and a conditional spread of options", () => {
    const content = [
      "function cli(args: string[], preload?: string) {",
      "  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');",
      "  return spawnSync(process.execPath, [...(preload ? ['--import', './hook.ts'] : []), '--import', 'tsx', join(ROOT, 'src', 'cli.ts'), ...args]);",
      "}",
      "",
    ].join("\n");
    const { targets, unresolved } = spawnedEntries(content, "test/a.test.ts", [""]);
    assert.deepEqual(unresolved, []);
    assert.deepEqual([...new Set(targets.filter((t) => t.required).map((t) => t.paths.join()))], ["src/cli.ts"]);
  });

  it("ignores other programs and arguments after the entry point", () => {
    assert.deepEqual(spawnedEntries("spawnSync('git', ['ls-files']); spawnSync('npm', [x]);\n", "a.test.ts", [""]), { targets: [], unresolved: [] });
    assert.deepEqual(spawnedEntries("spawnSync(process.execPath, ['src/e.ts', ...rest]);\n", "a.test.ts", [""]).unresolved, []);
  });

  it("reports an unknown argument before the entry point, a computed eval and an unknown cwd", () => {
    assert.equal(spawnedEntries("spawnSync(process.execPath, [...flags, 'src/e.ts']);\n", "a.test.ts", [""]).unresolved.length, 1);
    assert.equal(spawnedEntries("spawnSync(process.execPath, ['-e', `import(${JSON.stringify(p)})`]);\n", "a.test.ts", [""]).unresolved.length, 1);
    const unknownCwd = spawnedEntries("spawnSync(process.execPath, ['src/f.ts'], { cwd: dir });\n", "a.test.ts", [""]);
    assert.deepEqual(unknownCwd.targets.map((t) => [t.paths, t.suffix]), [[[], "src/f.ts"]]);
  });
});
