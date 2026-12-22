import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { ChangedFile, GitDelta } from "../../src/git/types.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { analyzeGoMetadata, goAdapter } from "../../src/repo/adapters/go.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import type { DependencyGraphResult } from "../../src/repo/types.js";

// #78: cgo, assembly, plugin and go:generate blockers are scoped to their package. Layout:
//   a (unrelated)   b (the blocker; imports c)   c   d (imports b)
// Synthetic go list metadata: no Go installation is needed and no repository code runs.

const allTests = ["a/a_test.go", "b/b_test.go", "c/c_test.go", "d/d_test.go"];

function delta(file: ChangedFile): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [file], directories: [],
    summary: { total: 1, added: 0, modified: 0, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0, [file.changeType]: 1 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

function planChange(graph: DependencyGraphResult, path: string) {
  const change = delta({ path, changeType: "modified" });
  const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
  const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
  return { impact, plan };
}

type Variant = "generate" | "cgo" | "asm" | "plugin" | "linkname";

async function fixture(variant: Variant, run: (graph: DependencyGraphResult) => void | Promise<void>, rootPackage = false) {
  const root = mkdtempSync(join(tmpdir(), "diffci-go-scoped-"));
  const bDir = rootPackage ? "" : "b";
  const at = (file: string) => bDir ? `${bDir}/${file}` : file;
  const bImport = rootPackage ? "example.com/project" : "example.com/project/b";
  const directive = variant === "generate" ? "//go:generate stringer -type=Kind\n"
    : variant === "linkname" ? 'import _ "unsafe"\n//go:linkname now runtime.nanotime\nfunc now() int64\n' : "";
  const files: Record<string, string> = {
    "go.mod": "module example.com/project\n\ngo 1.24\n",
    "a/a.go": "package a\nconst A = 1\n",
    "a/a_test.go": 'package a\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    [at("b.go")]: `package b\nimport "example.com/project/c"\n${directive}var B = c.C\n`,
    [at("b_test.go")]: 'package b\nimport "testing"\nfunc TestB(t *testing.T) {}\n',
    "c/c.go": "package c\nconst C = 3\n",
    "c/c_test.go": 'package c\nimport "testing"\nfunc TestC(t *testing.T) {}\n',
    "d/d.go": `package d\nimport "${bImport}"\nvar D = b.B\n`,
    "d/d_test.go": 'package d\nimport "testing"\nfunc TestD(t *testing.T) {}\n',
    ...(variant === "cgo" ? { [at("native.go")]: 'package b\n// #include <stdlib.h>\nimport "C"\n' } : {}),
    ...(variant === "asm" ? { [at("add_amd64.s")]: "TEXT ·add(SB),$0\n" } : {}),
  };
  const originalAnalyze = goAdapter.analyze;
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const bImports = ["example.com/project/c", ...(variant === "plugin" ? ["plugin"] : []), ...(variant === "linkname" ? ["unsafe"] : [])];
    const metadata = [
      { Dir: join(root, "a"), ImportPath: "example.com/project/a", Name: "a", GoFiles: ["a.go"], TestGoFiles: ["a_test.go"], TestImports: ["testing"] },
      { Dir: join(root, bDir), ImportPath: bImport, Name: "b", GoFiles: ["b.go"], CgoFiles: variant === "cgo" ? ["native.go"] : [], SFiles: variant === "asm" ? ["add_amd64.s"] : [], TestGoFiles: ["b_test.go"], Imports: bImports, TestImports: ["testing"] },
      { Dir: join(root, "c"), ImportPath: "example.com/project/c", Name: "c", GoFiles: ["c.go"], TestGoFiles: ["c_test.go"], TestImports: ["testing"] },
      { Dir: join(root, "d"), ImportPath: "example.com/project/d", Name: "d", GoFiles: ["d.go"], TestGoFiles: ["d_test.go"], Imports: [bImport], TestImports: ["testing"] },
    ].map(pkg => JSON.stringify(pkg)).join("\n");
    goAdapter.analyze = context => analyzeGoMetadata(context, metadata);
    await run(await buildDependencyGraph({ repoPath: root }));
  } finally {
    goAdapter.analyze = originalAnalyze;
    rmSync(root, { recursive: true, force: true });
  }
}

const reasons: Record<Exclude<Variant, "linkname">, string> = {
  generate: "Go b/b.go: generated dependencies require full validation",
  cgo: "Go example.com/project/b: cgo dependencies require full validation",
  asm: "Go example.com/project/b: native assembly/object dependencies require full validation",
  plugin: "Go example.com/project/b: runtime plugins require full validation",
};

for (const [variant, reason] of Object.entries(reasons) as Array<[Exclude<Variant, "linkname">, string]>) {
  test(`Go ${variant} blocker is scoped to its package (#78)`, async t => {
    await fixture(variant, async graph => {
      assert.deepEqual(graph.adapterBlockers, []);
      assert.deepEqual(graph.scopedAdapterBlockers?.map(blocker => [blocker.reason, blocker.directories]), [[reason, ["b"]]]);

      await t.test("a change to an unrelated package stays selective", () => {
        const { impact, plan } = planChange(graph, "a/a.go");
        assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("\n"));
        assert.equal(plan.mode, "SELECTIVE");
        assert.deepEqual(plan.selectedTests, ["a/a_test.go"]);
      });
      // The blocking package itself, a package it imports, and a package importing it all reach it.
      for (const path of ["b/b.go", "c/c.go", "d/d.go"]) {
        await t.test(`a change to ${path} still falls back`, () => {
          const { impact, plan } = planChange(graph, path);
          assert.equal(impact.fallbackRequired, true);
          assert.ok(impact.fallbackReasons.includes(reason), impact.fallbackReasons.join("\n"));
          assert.equal(plan.mode, "FULL");
          assert.deepEqual([...plan.selectedTests].sort(), allTests);
        });
      }
    });
  });
}

test("Go go:linkname stays a global blocker (#78)", async () => {
  await fixture("linkname", graph => {
    assert.ok(graph.adapterBlockers?.includes("Go b/b.go: linked dependencies require full validation"), graph.adapterBlockers?.join("\n"));
    const { impact, plan } = planChange(graph, "a/a.go");
    assert.equal(impact.fallbackRequired, true);
    assert.equal(plan.mode, "FULL");
  });
});

test("Go go:generate in the root package stays global: there is no narrower directory (#78)", async () => {
  await fixture("generate", graph => {
    assert.ok(graph.adapterBlockers?.includes("Go b.go: generated dependencies require full validation"), graph.adapterBlockers?.join("\n"));
    const { impact } = planChange(graph, "a/a.go");
    assert.equal(impact.fallbackRequired, true);
  }, true);
});
