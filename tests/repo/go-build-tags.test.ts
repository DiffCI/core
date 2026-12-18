// SPDX-License-Identifier: MIT
/** Real offline Go metadata and execution fixtures for the GOFLAGS-only step of #82. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { GitDelta } from "../../src/git/types.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { goAdapter } from "../../src/repo/adapters/go.js";
import { parseGoTestOutput } from "../../src/repo/adapters/go-test.js";
import { analyzeRepository } from "../../src/repo/analyzer.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

function goInstalled(): boolean {
  try { execFileSync("go", ["version"], { stdio: "ignore", timeout: 10_000 }); return true; }
  catch { return false; }
}
const skip = goInstalled() ? false : "go is not installed";

async function fixture(flags: string, run: (root: string, files: string[]) => Promise<void> | void, persisted = false) {
  const root = mkdtempSync(join(tmpdir(), "diffci-go-tags-"));
  const keys = ["GOFLAGS", "GOENV", "GOOS", "GOARCH", "CGO_ENABLED", "GOTOOLCHAIN"];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const files: Record<string, string> = {
    "go.mod": "module example.com/tags\n\ngo 1.24\n",
    "shared/value.go": "package shared\nfunc Value() int { return 2 }\n",
    "shared/value_test.go": 'package shared\nimport "testing"\nfunc TestValue(t *testing.T) { if Value() != 1 { t.Fatal(Value()) } }\n',
    "integration/check.go": '//go:build integration\n\npackage integration\nimport "example.com/tags/shared"\nfunc Value() int { return shared.Value() }\n',
    "integration/check_test.go": '//go:build integration\n\npackage integration\nimport "testing"\nfunc TestIntegration(t *testing.T) { if Value() != 1 { t.Fatal(Value()) } }\n',
    "integration/extra_test.go": '//go:build integration && extra\n\npackage integration\nimport "testing"\nfunc TestExtra(t *testing.T) {}\n',
    "unrelated/value.go": "package unrelated\nconst Value = 3\n",
    "unrelated/value_test.go": 'package unrelated\nimport "testing"\nfunc TestUnrelated(t *testing.T) {}\n',
  };
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    process.env.GOENV = "off";
    process.env.GOFLAGS = flags;
    process.env.CGO_ENABLED = "0";
    process.env.GOTOOLCHAIN = "local";
    delete process.env.GOOS;
    delete process.env.GOARCH;
    if (persisted) {
      const goEnv = join(root, ".goenv");
      writeFileSync(goEnv, `GOFLAGS=${flags}\n`);
      process.env.GOENV = goEnv;
      delete process.env.GOFLAGS;
    }
    await run(root, Object.keys(files));
  } finally {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
}

const delta: GitDelta = {
  baseSha: "base", headSha: "head", files: [{ path: "shared/value.go", changeType: "modified" }], directories: [],
  summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
  analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
};

for (const flags of ["-tags=integration", "-tags=integration,extra", "  -tags=integration  "]) {
  test(`Go ${JSON.stringify(flags)} selects tagged importers and pins execution to the analysed flags`, { skip }, async () => {
    await fixture(flags, async root => {
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.deepEqual(graph.adapterBlockers, []);
      const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile);
      const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta, impact, profile: graph.profile });
      assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
      const expected = ["integration/check_test.go", "shared/value_test.go"];
      if (flags.includes("extra")) expected.push("integration/extra_test.go");
      assert.deepEqual([...plan.selectedTests].sort(), expected.sort());
      assert.deepEqual(plan.skippedTests, ["unrelated/value_test.go"]);
      assert.equal(plan.commandSpecs.length, 1);
      const command = plan.commandSpecs[0]!;
      assert.equal(command.env?.GOFLAGS, flags.trim());
      assert.deepEqual(command.args, ["test", "-mod=readonly", "-json", "-count=1", "./integration", "./shared"]);
      // A different caller environment must not silently remove the analysed tags at execution time.
      process.env.GOFLAGS = "-tags=extra";
      const executed = spawnSync(command.executable, command.args, {
        cwd: root, env: { ...process.env, ...command.env }, encoding: "utf8", timeout: 60_000, windowsHide: true,
      });
      assert.equal(executed.error, undefined);
      assert.equal(executed.status, 1, executed.stderr);
      const outcome = parseGoTestOutput(executed.stdout);
      assert.ok(outcome?.failedNames.includes("example.com/tags/integration/TestIntegration"), executed.stdout);
    });
  });
}

test("Go tags configured through go env are pinned for analysis and execution", { skip }, async () => {
  await fixture("-tags=integration", (root, files) => {
    const result = goAdapter.analyze({ repoPath: root, files, profile: analyzeRepository({ repoPath: root }) });
    assert.deepEqual(result.blockers, []);
    assert.ok(result.testFiles.includes("integration/check_test.go"));
    assert.equal(result.executionEnv?.GOFLAGS, "-tags=integration");
  }, true);
});

for (const flags of ["", "-tags=extra"]) {
  test(`Go ${JSON.stringify(flags)} still falls back for a package excluded by its build tags`, { skip }, async () => {
    await fixture(flags, (root, files) => {
      const result = goAdapter.analyze({ repoPath: root, files, profile: analyzeRepository({ repoPath: root }) });
      assert.ok(result.blockers.some(reason => reason.includes("Go files outside the active build context")), result.blockers.join("; "));
    });
  });
}

for (const flags of ["-race", "-tags=integration -mod=readonly", "-tags=integration -ldflags=-s",
  "-tags=integration -gcflags=all=-N", "-tags=integration -overlay=overlay.json", "-tags=integration -tags=extra"]) {
  test(`Go still refuses unsupported GOFLAGS ${JSON.stringify(flags)}`, { skip }, async () => {
    await fixture(flags, (root, files) => {
      const result = goAdapter.analyze({ repoPath: root, files, profile: analyzeRepository({ repoPath: root }) });
      assert.ok(result.blockers.includes("Go custom build flags or incomplete build context require full validation"), result.blockers.join("; "));
      assert.deepEqual(result.testFiles, []);
      assert.equal(result.executionEnv, undefined);
    });
  });
}
