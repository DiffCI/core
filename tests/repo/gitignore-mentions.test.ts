// SPDX-License-Identifier: MIT
/** Which mentions of `.gitignore` in a test could read the repository's own file (2026-12-31). */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitDelta } from "../../src/git/types.js";
import { mayReadGitignore } from "../../src/repo/gitignore.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const reads = (content: string, target = ".gitignore", path = "test/a.test.ts") => mayReadGitignore(path, content, target);

test("mentions that cannot read the repository's .gitignore are dismissed", () => {
  for (const content of [
    "const a = 1;",
    "// the root .gitignore lists dist/\nconst a = 1;",
    "writeFileSync(join(dir, '.gitignore'), 'dist/\\n');",
    "write(dir, '.gitignore', 'dist/\\n');",
    "commit({ '.gitignore': 'dist/\\n' });",
    "it('warns when .gitignore hides a file', () => {});",
    "test.skip('reads .gitignore', async () => {});",
    "assert.match(output, /Warning: \\.gitignore/);",
    "decide('packages/app/.gitignore');",
  ]) assert.equal(reads(content), false, content);
});

test("mentions that could read it, or are unclear, count", () => {
  for (const content of [
    "readFileSync('.gitignore', 'utf8');",
    "readFileSync(join(root, '.gitignore'), 'utf8');",
    "readFileSync('../.gitignore', 'utf8');",
    "readFileSync(`${root}/.gitignore`, 'utf8');",
    "execSync('cat .gitignore');",
    "const file = '.gitignore';",
    "copyFileSync('.gitignore', target);",
    "writeFileSync(out, '.gitignore');",
    "assert.deepEqual(tree, { '.gitignore': 'dist/\\n' });",
    "expectFiles({ '.gitignore': 'dist/\\n' });",
    "const expected = { '.gitignore': 'dist/\\n' };",
    "files.filter((file) => /\\.gitignore$/.test(file));",
    "it('reads .gitignore', () => { readFileSync('.gitignore'); });",
    "writeFileSync(join(dir, '.gitignore'), readFileSync('.gitignore'));",
  ]) assert.equal(reads(content), true, content);
});

test("a path to another directory's .gitignore does not count, its own path does", () => {
  const content = "readFileSync('packages/app/.gitignore', 'utf8');";
  assert.equal(reads(content), false);
  assert.equal(reads(content, "packages/web/.gitignore"), false);
  assert.equal(reads(content, "packages/app/.gitignore"), true);
  assert.equal(reads("readFileSync('app/.gitignore');", "packages/app/.gitignore"), true);
  assert.equal(reads("readFileSync('../app/.gitignore');", "packages/app/.gitignore"), true);
});

test("a mention in a language that is not parsed counts", () => {
  assert.equal(reads("# .gitignore", ".gitignore", "tests/test_a.py"), true);
});

test("a test that writes a fixture .gitignore does not force a full run for the repository's own", async () => {
  const root = mkdtempSync(join(tmpdir(), "diffci-gitignore-mention-"));
  const write = (path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  try {
    const files = ["package.json", ".gitignore", "test/a.test.js"];
    write("package.json", JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "node --test" } }));
    write(".gitignore", "dist/\n");
    const analyze = async (line: string) => {
      write("test/a.test.js", `import { readFileSync, writeFileSync } from "node:fs";\n${line}\n`);
      const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules"] });
      const delta: GitDelta = {
        baseSha: "base", headSha: "head", files: [{ path: ".gitignore", changeType: "modified" }], directories: [],
        summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
        analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
      };
      const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set(files), readRepositoryFile: (path: string) => readFileSync(join(root, path), "utf8") });
      return impact.riskSignals.some((signal) => signal.reason === "UNKNOWN_FILE");
    };
    assert.equal(await analyze("writeFileSync(dir + '/x', ''); writeFileSync(join(dir, '.gitignore'), 'x');"), false);
    assert.equal(await analyze("readFileSync('.gitignore', 'utf8');"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
