// SPDX-License-Identifier: MIT
/**
 * #82: build tag sets declared in diffci.json (`"go": { "tags": [[], ["integration"]] }`). Go is listed once per
 * set; a selected package runs once under each set that compiles its tests, with that set's GOFLAGS pinned.
 * Synthetic fixtures cover metadata handling. The #524 regression exercises real Go package listing and tests.
 */
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { GitDelta } from "../../src/git/types.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { analyzeGoMetadata, analyzeGoTagSets, goAdapter } from "../../src/repo/adapters/go.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { readRepositoryConfig } from "../../src/repo/repo-config.js";
import type { DependencyGraphResult, RepositoryProfile } from "../../src/repo/types.js";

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

const ENV = { GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0", GOFLAGS: "" };

/** `mode`: "declared" lists with both sets; "undeclared" with the default context only. */
async function fixture(mode: "declared" | "undeclared", run: (graph: DependencyGraphResult) => void | Promise<void>, ignoredFooFiles: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "diffci-go-tags-"));
  const files: Record<string, string> = {
    "go.mod": "module example.com/app\n\ngo 1.24\n",
    "foo/foo.go": "package foo\nfunc Foo() int { return 1 }\n",
    "foo/foo_test.go": 'package foo\nimport "testing"\nfunc TestFoo(t *testing.T) {}\n',
    "foo/foo_integration_test.go": '//go:build integration\n\npackage foo\nimport "testing"\nfunc TestFooIntegration(t *testing.T) {}\n',
    "bar/bar.go": "package bar\nconst Bar = 2\n",
    "bar/bar_test.go": 'package bar\nimport "testing"\nfunc TestBar(t *testing.T) {}\n',
    ...Object.fromEntries(Object.entries(ignoredFooFiles).map(([name, content]) => [`foo/${name}`, content])),
  };
  const originalAnalyze = goAdapter.analyze;
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const list = (integration: boolean) => [
      { Dir: join(root, "foo"), ImportPath: "example.com/app/foo", Name: "foo", GoFiles: ["foo.go"],
        TestGoFiles: integration ? ["foo_integration_test.go", "foo_test.go"] : ["foo_test.go"],
        IgnoredGoFiles: [...(integration ? [] : ["foo_integration_test.go"]), ...Object.keys(ignoredFooFiles)],
        TestImports: ["testing"] },
      { Dir: join(root, "bar"), ImportPath: "example.com/app/bar", Name: "bar", GoFiles: ["bar.go"], TestGoFiles: ["bar_test.go"], TestImports: ["testing"] },
    ].map(pkg => JSON.stringify(pkg)).join("\n");
    goAdapter.analyze = context => {
      const result = mode === "declared"
        ? analyzeGoTagSets(context, [list(false), list(true)], ["", "-tags=integration"])
        : analyzeGoMetadata(context, list(false));
      result.executionEnv = { ...ENV };
      return result;
    };
    await run(await buildDependencyGraph({ repoPath: root }));
  } finally {
    goAdapter.analyze = originalAnalyze;
    rmSync(root, { recursive: true, force: true });
  }
}

const commands = (plan: ReturnType<typeof planFor>["plan"]) =>
  (plan.commandSpecs ?? []).filter(spec => spec.executable === "go").map(spec => ({ goflags: spec.env?.GOFLAGS, args: spec.args.slice(spec.args.indexOf("-count=1") + 1) }));

test("with declared tag sets, a change selects its package under both sets (#82)", async t => {
  await fixture("declared", async graph => {
    assert.deepEqual(graph.adapterBlockers, []);
    assert.deepEqual(graph.profile.goTestTagSets, {
      "bar/bar_test.go": ["", "-tags=integration"],
      "foo/foo_integration_test.go": ["-tags=integration"],
      "foo/foo_test.go": ["", "-tags=integration"],
    });

    await t.test("foo.go runs ./foo plainly and with -tags=integration", () => {
      const { impact, plan } = planFor(graph, "foo/foo.go");
      assert.equal(impact.fallbackRequired, false, impact.fallbackReasons.join("\n"));
      assert.equal(plan.mode, "SELECTIVE");
      assert.deepEqual(plan.selectedTests, ["foo/foo_integration_test.go", "foo/foo_test.go"]);
      assert.deepEqual(commands(plan), [{ goflags: "", args: ["./foo"] }, { goflags: "-tags=integration", args: ["./foo"] }]);
      const labels = plan.commandSynthesis?.status === "OK" ? plan.commandSynthesis.groups?.map(group => group.label) : [];
      assert.deepEqual(labels, ["Go package tests", "Go package tests (tags: integration)"]);
    });

    await t.test("an integration-only test file runs only under its tag set", () => {
      const { plan } = planFor(graph, "foo/foo_integration_test.go");
      assert.equal(plan.mode, "SELECTIVE");
      assert.ok(plan.selectedTests.includes("foo/foo_integration_test.go"), JSON.stringify(plan.selectedTests));
      assert.ok(commands(plan).some(command => command.goflags === "-tags=integration" && command.args.includes("./foo")), JSON.stringify(commands(plan)));
    });

    await t.test("an unrelated package is not selected", () => {
      const { plan } = planFor(graph, "bar/bar.go");
      assert.deepEqual(plan.selectedTests, ["bar/bar_test.go"]);
      assert.ok(commands(plan).every(command => command.args.join(" ") === "./bar"), JSON.stringify(commands(plan)));
    });
  });
});

test("without the declaration, the tag-gated test is not a test and runs under one context (#82)", async () => {
  await fixture("undeclared", graph => {
    assert.equal(graph.profile.goTestTagSets, undefined);
    const { plan } = planFor(graph, "foo/foo.go");
    assert.deepEqual(plan.selectedTests, ["foo/foo_test.go"]);
    assert.deepEqual(commands(plan), [{ goflags: "", args: ["./foo"] }]);
  });
});

test("a Go file that no declared tag set includes still falls back (#82)", async () => {
  await fixture("declared", graph => {
    assert.ok(graph.adapterBlockers?.some(reason => reason.startsWith("Go files outside the active build context") && reason.includes("foo/foo_e2e_test.go")), JSON.stringify(graph.adapterBlockers));
    assert.equal(planFor(graph, "bar/bar.go").plan.mode, "FULL");
  }, { "foo_e2e_test.go": '//go:build e2e\n\npackage foo\n' });
});

const goVersion = spawnSync("go", ["version"], { stdio: "ignore", timeout: 10_000, windowsHide: true });

test("real Go files ignored by every declared build tag set require full validation (#524)", {
  skip: goVersion.status === 0 ? false : "Go toolchain unavailable",
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "diffci-go-tag-coverage-"));
  const originalEnv = process.env;
  const config = (tags: string[][]) => writeFileSync(join(root, "diffci.json"), JSON.stringify({ go: { tags } }));
  try {
    process.env = { ...originalEnv, GOENV: "off", GOFLAGS: "", GOWORK: "off", GO111MODULE: "on", GOTOOLCHAIN: "local", CGO_ENABLED: "0" };
    delete process.env.GOOS;
    delete process.env.GOARCH;
    config([[], ["integration"]]);
    writeFileSync(join(root, "go.mod"), "module example.com/app\n\ngo 1.24\n");
    mkdirSync(join(root, "foo"));
    writeFileSync(join(root, "foo/foo.go"), "package foo\nfunc Foo() int { return 1 }\n");
    writeFileSync(join(root, "foo/foo_test.go"), 'package foo\nimport "testing"\nfunc TestFoo(t *testing.T) {}\n');
    writeFileSync(join(root, "foo/foo_integration_test.go"), '//go:build integration\n\npackage foo\nimport "testing"\nfunc TestFooIntegration(t *testing.T) {}\n');
    const covered = planFor(await buildDependencyGraph({ repoPath: root }), "foo/foo.go").plan;
    assert.equal(covered.mode, "SELECTIVE", covered.fallbackReasons.join("\n"));
    assert.deepEqual(commands(covered), [{ goflags: "", args: ["./foo"] }, { goflags: "-tags=integration", args: ["./foo"] }]);

    writeFileSync(join(root, "foo/foo_e2e_test.go"), '//go:build e2e\n\npackage foo\nimport "testing"\nfunc TestFooE2E(t *testing.T) {}\n');
    for (const tags of [[[], ["integration"]], [["integration"]]]) {
      config(tags);
      const uncovered = planFor(await buildDependencyGraph({ repoPath: root }), "foo/foo.go").plan;
      assert.equal(uncovered.mode, "FULL", JSON.stringify(tags));
      assert.ok(uncovered.fallbackReasons.includes("Go files outside the active build context require full validation: foo/foo_e2e_test.go"), uncovered.fallbackReasons.join("\n"));
    }

    for (const command of covered.commandSpecs) {
      const output = execFileSync(command.executable, command.args, {
        cwd: root, env: { ...process.env, ...command.env }, encoding: "utf8", timeout: 120_000, windowsHide: true,
      });
      const testsRun = output.trim().split("\n").map(line => JSON.parse(line))
        .filter(event => event.Action === "run").map(event => event.Test).sort();
      assert.deepEqual(testsRun, command.env?.GOFLAGS === "-tags=integration" ? ["TestFoo", "TestFooIntegration"] : ["TestFoo"]);
    }
  } finally {
    process.env = originalEnv;
    rmSync(root, { recursive: true, force: true });
  }
});

test("go.tags is validated; malformed sets are a configuration error (#82)", () => {
  const root = mkdtempSync(join(tmpdir(), "diffci-go-tags-config-"));
  const read = (go: unknown) => { writeFileSync(join(root, "diffci.json"), JSON.stringify({ go })); return readRepositoryConfig(root); };
  try {
    assert.deepEqual(read({ tags: [[], ["integration", "e2e"]] }).go, { tags: [[], ["e2e", "integration"]] });
    assert.deepEqual(read({ scope: "root-module", tags: [["integration"]] }).go, { scope: "root-module", tags: [["integration"]] });
    for (const tags of [[], "integration", [["a b"]], [["-race"]], [[], []], [["a", "b"], ["b", "a"]], [["x", "x"]], [[1]]]) {
      assert.match(read({ tags }).configurationError ?? "", /^Invalid go\.tags/, JSON.stringify(tags));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("declared tag sets with independent nested modules fall back before go runs (#82)", () => {
  const root = mkdtempSync(join(tmpdir(), "diffci-go-tags-nested-"));
  try {
    const profile = { diffciConfig: { go: { tags: [[], ["integration"]] } } } as unknown as RepositoryProfile;
    const result = goAdapter.analyze({ repoPath: root, files: ["go.mod", "main.go", "tools/go.mod", "tools/tool.go"], profile });
    assert.deepEqual(result.blockers, ["Go build tag sets with independent nested modules require full validation"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
