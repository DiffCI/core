// SPDX-License-Identifier: MIT
/**
 * #77: a Go server beside a TypeScript frontend (comentario, Gitea). Without a declaration every change falls
 * back, because the two languages reach each other without imports (an E2E spec calling the Go API). With
 * `go.crossLanguage`, the repository states those edges are all in `inputs`: a Go change selects its Go tests
 * plus the declared specs, a TypeScript change selects only its Vitest tests, and a shared contract still
 * falls back. Synthetic go list metadata: no Go installation is needed and no repository code runs.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { GitDelta } from "../../src/git/types.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { analyzeGoMetadata, goAdapter } from "../../src/repo/adapters/go.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import type { DependencyGraphResult } from "../../src/repo/types.js";

const MIXED = "Mixed Go/JavaScript repositories require explicit cross-language dependencies; full validation required";
const BECAUSE = "web/e2e specs call the Go API over HTTP; nothing else crosses";

function delta(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

function planFor(graph: DependencyGraphResult, path: string) {
  const change = delta(path);
  const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
  const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
  return { impact, plan };
}

async function fixture(diffci: Record<string, unknown> | undefined, run: (graph: DependencyGraphResult) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "diffci-go-cross-language-"));
  const files: Record<string, string> = {
    "go.mod": "module example.com/app\n\ngo 1.24\n",
    "server/api.go": "package server\nfunc Health() string { return \"ok\" }\n",
    "server/api_test.go": 'package server\nimport "testing"\nfunc TestHealth(t *testing.T) { if Health() != "ok" { t.Fatal() } }\n',
    "package.json": JSON.stringify({ name: "web", private: true, scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8", typescript: "5.9.3" } }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true }, include: ["web"] }),
    "web/src/format.ts": "export const format = (n: number) => n.toFixed(2);\n",
    "web/src/format.test.ts": "import { it } from 'vitest'; import { format } from './format'; it('formats', () => { format(1); });\n",
    "web/src/other.ts": "export const other = () => 'other';\n",
    "web/src/__tests__/other.test.ts": "import { it } from 'vitest'; import { other } from '../other'; it('works', () => { other(); });\n",
    "web/e2e/health.test.ts": "import { it } from 'vitest'; it('calls the Go API', async () => {});\n",
    "api/openapi.yaml": "openapi: 3.1.0\n",
    ...(diffci ? { "diffci.json": JSON.stringify(diffci) } : {}),
  };
  const originalAnalyze = goAdapter.analyze;
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const metadata = JSON.stringify({ Dir: join(root, "server"), ImportPath: "example.com/app/server", Name: "server", GoFiles: ["api.go"], TestGoFiles: ["api_test.go"], TestImports: ["testing"] });
    goAdapter.analyze = context => analyzeGoMetadata(context, metadata);
    await run(await buildDependencyGraph({ repoPath: root }));
  } finally {
    goAdapter.analyze = originalAnalyze;
    rmSync(root, { recursive: true, force: true });
  }
}

const declared = { go: { crossLanguage: { because: BECAUSE } }, inputs: [{ files: ["server/**"], tests: ["web/e2e/**/*.test.ts"] }] };

test("an undeclared Go + TypeScript layout still falls back (#77)", async () => {
  await fixture({ inputs: declared.inputs }, graph => {
    assert.ok(graph.adapterBlockers?.includes(MIXED), JSON.stringify(graph.adapterBlockers));
    for (const path of ["server/api.go", "web/src/format.ts"]) assert.equal(planFor(graph, path).plan.mode, "FULL", path);
  });
});

test("go.crossLanguage lifts the mixed Go/JavaScript blocker (#77)", async t => {
  await fixture(declared, async graph => {
    assert.ok(!(graph.adapterBlockers ?? []).includes(MIXED), JSON.stringify(graph.adapterBlockers));
    assert.equal(graph.profile.diffciConfig?.configurationError, undefined);

    await t.test("a Go change runs its Go tests and the declared e2e specs", () => {
      const { impact, plan } = planFor(graph, "server/api.go");
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("\n"));
      assert.equal(plan.mode, "SELECTIVE");
      assert.deepEqual([...plan.selectedTests].sort(), ["server/api_test.go", "web/e2e/health.test.ts"]);
    });

    await t.test("a TypeScript change runs only its Vitest tests, and the plan shows the declaration", () => {
      const { impact, plan } = planFor(graph, "web/src/format.ts");
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("\n"));
      assert.equal(plan.mode, "SELECTIVE");
      assert.deepEqual(plan.selectedTests, ["web/src/format.test.ts"]);
      assert.ok(impact.evidence.some(item => item.reason === "DECLARED_INPUT" && item.message.includes(BECAUSE)), JSON.stringify(impact.evidence));
    });

    await t.test("a TypeScript change under a __tests__ directory stays selective", () => {
      for (const path of ["web/src/other.ts", "web/src/__tests__/other.test.ts"]) {
        const { impact, plan } = planFor(graph, path);
        assert.equal(impact.fallbackRequired, false, `${path}: ${impact.fallbackReasons.join("\n")}`);
        assert.deepEqual(plan.selectedTests, ["web/src/__tests__/other.test.ts"], path);
      }
    });

    await t.test("an undeclared shared contract still falls back", () => {
      const { impact, plan } = planFor(graph, "api/openapi.yaml");
      assert.equal(impact.fallbackRequired, true);
      assert.equal(plan.mode, "FULL");
    });
  });
});

test("a malformed go.crossLanguage is a configuration error, not a silent opt-in (#77)", async () => {
  for (const crossLanguage of [true, {}, { because: " " }, { because: "x", trust: true }]) {
    await fixture({ go: { crossLanguage } }, graph => {
      assert.match(graph.profile.diffciConfig?.configurationError ?? "", /^Invalid go\.crossLanguage/, JSON.stringify(crossLanguage));
      assert.ok(graph.adapterBlockers?.includes(MIXED), JSON.stringify(crossLanguage));
    });
  }
});
