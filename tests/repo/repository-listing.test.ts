// SPDX-License-Identifier: MIT
// DiffCI/core#363 finding 4: a test that reads every tracked file depends on every file; one that only lists
// them depends on additions, deletions and renames.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { ChangeType, GitDelta } from "../../src/git/types.js";
import { repositoryFileReader, repositoryListing } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

const files: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", noEmit: true, allowImportingTsExtensions: true }, include: ["src", "test"] }),
  "src/a.ts": "export const a = 1;\n",
  "docs/guide.md": "# Guide\n",
  "test/a.test.ts": "import { a } from '../src/a.ts';\na;\n",
  // QM's test/qm-brand.test.ts: reads every tracked file's content.
  "test/brand.test.ts": [
    "import { execFileSync } from 'node:child_process';",
    "import { readFileSync } from 'node:fs';",
    "const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\\0').filter(Boolean);",
    "for (const path of tracked) if (/legacy/.test(readFileSync(path, 'utf8'))) throw new Error(path);",
    "",
  ].join("\n"),
  // QM's test/deployment-skill.test.ts: only the list of names.
  "test/names.test.ts": [
    "import { readdirSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');",
    "const names = readdirSync(ROOT, { recursive: true });",
    "if (names.length === 0) throw new Error('empty');",
    "",
  ].join("\n"),
};

function delta(path: string, changeType: ChangeType): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType }], directories: [],
    summary: { total: 1, added: changeType === "added" ? 1 : 0, modified: changeType === "modified" ? 1 : 0, deleted: changeType === "deleted" ? 1 : 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

async function selected(path: string, changeType: ChangeType, extra: Record<string, string> = {}): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "diffci-repository-listing-"));
  try {
    const all = { ...files, ...extra };
    for (const [file, content] of Object.entries(all)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
    const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules"] });
    const impact = new ImpactAnalyzer().analyze(delta(path, changeType), graph, graph.profile, { repositoryFiles: new Set(Object.keys(all)), readRepositoryFile: repositoryFileReader(root) });
    return impact.affectedTests.map((test) => test.path).sort();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("whole-repository listers", () => {
  it("a test reading every tracked file is selected for any change, documentation included", async () => {
    assert.deepEqual(await selected("src/a.ts", "modified"), ["test/a.test.ts", "test/brand.test.ts"]);
    assert.ok((await selected("docs/guide.md", "modified")).includes("test/brand.test.ts"));
  });

  it("a test listing names only is selected for an addition, not a modification", async () => {
    assert.ok(!(await selected("src/a.ts", "modified")).includes("test/names.test.ts"));
    assert.ok((await selected("src/new.ts", "added", { "src/new.ts": "export const n = 1;\n" })).includes("test/names.test.ts"));
    assert.ok((await selected("docs/old.md", "deleted")).includes("test/names.test.ts"));
  });
});

describe("repositoryListing", () => {
  it("classifies listers", () => {
    assert.equal(repositoryListing(files["test/brand.test.ts"], "test/brand.test.ts"), "contents");
    assert.equal(repositoryListing(files["test/names.test.ts"], "test/names.test.ts"), "names");
    assert.equal(repositoryListing("const out = execSync('git grep -n legacy');\n", "x.test.ts"), "contents");
    const walker = "function walk(dir: string): string[] { return readdirSync(dir).flatMap((e) => walk(e)); }\nfor (const f of walk(process.cwd())) readFileSync(f);\n";
    assert.equal(repositoryListing(walker, "test/w.test.ts"), "contents");
  });

  it("ignores walks of a named directory and comments", () => {
    assert.equal(repositoryListing("readdirSync(join(__dirname, 'fixtures'));\n", "test/x.test.ts"), undefined);
    assert.equal(repositoryListing("// git ls-files\nreadFileSync('a');\n", "test/x.test.ts"), undefined);
    assert.equal(repositoryListing("readdirSync(__dirname);\n", "test/x.test.ts"), undefined);
    // A fixture's source text, not a command this test runs.
    assert.equal(repositoryListing("write('a.test.ts', \"execFileSync('git', ['ls-files'])\");\nreadFileSync('x');\n", "test/x.test.ts"), undefined);
    // A local walker called with a directory relative to its own base.
    assert.equal(repositoryListing("const walk = (dir: string) => readdirSync(join(tmp, dir));\nwalk('');\n", "test/x.test.ts"), undefined);
  });
});
