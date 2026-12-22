// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { analyzeRepository } from "../../src/repo/analyzer.js";
import { detectNativeTestSelection } from "../../src/repo/native-selection.js";
import { readRepositoryConfig } from "../../src/repo/repo-config.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import type { CITaskDefinition } from "../../src/planner/task-registry.js";

describe("native test selection detection", () => {
  const input = (over: object = {}) => ({ scripts: {}, dependencies: [], devDependencies: [], ...over });

  it("treats a repository whose test script runs Nx, Turbo or Lerna as selecting its own tests", () => {
    assert.equal(detectNativeTestSelection(input({ scripts: { test: "nx run-many -t test" } }))?.tool, "nx");
    assert.equal(detectNativeTestSelection(input({ scripts: { "test:unit": "pnpm exec turbo run test:unit:run --continue=always --" } }))?.tool, "turbo");
    assert.equal(detectNativeTestSelection(input({ scripts: { ci: "lerna run test --since main" } }))?.tool, "lerna");
    assert.equal(detectNativeTestSelection(input({ scripts: { ci: "npm run lint && turbo run test" } }))?.tool, "turbo");
  });

  it("does not count an orchestrator that only builds, so DiffCI selects when the tests run plain", () => {
    assert.equal(detectNativeTestSelection(input({ devDependencies: ["turbo", "vitest"], scripts: { build: "turbo run build", test: "vitest run" } })), undefined);
    assert.equal(detectNativeTestSelection(input({ devDependencies: ["nx"], scripts: { lint: "nx run-many -t lint", test: "jest" } })), undefined);
    assert.equal(detectNativeTestSelection(input({ devDependencies: ["lerna"] })), undefined);
  });

  it("treats Vitest and Jest as selecting only when a gating script passes a change-based flag", () => {
    assert.equal(detectNativeTestSelection(input({ scripts: { test: "vitest --changed origin/main" } }))?.tool, "vitest");
    assert.equal(detectNativeTestSelection(input({ scripts: { "test:ci": "vitest related src/a.ts" } }))?.tool, "vitest");
    assert.equal(detectNativeTestSelection(input({ scripts: { test: "jest --onlyChanged" } }))?.tool, "jest");
    assert.equal(detectNativeTestSelection(input({ scripts: { ci: "lint && jest --changedSince=main" } }))?.tool, "jest");
  });

  it("leaves plain Vitest and Jest to DiffCI, since they run everything", () => {
    assert.equal(detectNativeTestSelection(input({ devDependencies: ["vitest"], scripts: { test: "vitest run" } })), undefined);
    assert.equal(detectNativeTestSelection(input({ devDependencies: ["jest"], scripts: { test: "jest" } })), undefined);
  });

  it("ignores a change-based flag in a script that gates nothing", () => {
    assert.equal(detectNativeTestSelection(input({ scripts: { dev: "vitest --changed" } })), undefined);
  });

  it("puts an orchestrator ahead of the runner under it", () => {
    assert.equal(detectNativeTestSelection(input({ scripts: { test: "vitest --changed", ci: "turbo run test" } }))?.tool, "turbo");
  });

  it("finds nothing in a repository with none of these tools", () => {
    assert.equal(detectNativeTestSelection(input({ devDependencies: ["mocha"], scripts: { test: "mocha" } })), undefined);
  });
});

describe("moon (#449)", () => {
  const input = (over: object = {}) => ({ scripts: {}, dependencies: [], devDependencies: [], moonWorkspace: true, ...over });
  const workflow = (command: string) => ({ workflowCommands: [{ workflow: "ci.yml", command }] });

  it("delegates when a gating script runs moon ci, moon check or an affected moon run", () => {
    assert.deepEqual(detectNativeTestSelection(input({ scripts: { test: "moon run :test --affected" } })), { tool: "moon", evidence: "script test: moon run :test --affected" });
    assert.equal(detectNativeTestSelection(input({ scripts: { ci: "moon ci" } }))?.tool, "moon");
    assert.equal(detectNativeTestSelection(input({ scripts: { check: "pnpm moon check --all" } }))?.tool, "moon");
  });

  it("delegates when only a CI workflow step runs moon", () => {
    assert.deepEqual(detectNativeTestSelection(input(workflow("moon ci"))), { tool: "moon", evidence: "workflow ci.yml: moon ci" });
    assert.equal(detectNativeTestSelection(input(workflow("git fetch --depth 100\nmoon ci --base origin/main")))?.tool, "moon");
    assert.equal(detectNativeTestSelection(input(workflow("moon run web:test-unit api:test --affected")))?.tool, "moon");
  });

  it("does not count moon commands that narrow no tests", () => {
    assert.equal(detectNativeTestSelection(input({ scripts: { test: "moon run :test" } })), undefined, "no --affected");
    assert.equal(detectNativeTestSelection(input({ scripts: { build: "moon ci" } })), undefined, "a build script gates no tests");
    assert.equal(detectNativeTestSelection(input(workflow("moon run app:build --affected"))), undefined, "a build target");
    assert.equal(detectNativeTestSelection(input(workflow("moon setup && moon sync"))), undefined);
  });

  it("needs a moon workspace: .moon/workspace.yml alone narrows nothing, and moon outside one is not moon", () => {
    assert.equal(detectNativeTestSelection(input({ scripts: { test: "vitest run" } })), undefined);
    assert.equal(detectNativeTestSelection(input({ moonWorkspace: false, scripts: { ci: "moon ci" }, ...workflow("moon ci") })), undefined);
  });
});

describe("moon detection in a repository (#449)", () => {
  const repo = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "diffci-moon-"));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    return root;
  };
  const ciWorkflow = "on: pull_request\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: moon ci\n";

  it("delegates a moon workspace whose CI runs moon ci", () => {
    const root = repo({ ".moon/workspace.yml": "projects:\n  - 'apps/*'\n", ".github/workflows/ci.yml": ciWorkflow, "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run" } }) });
    try {
      assert.deepEqual(analyzeRepository({ repoPath: root }).nativeTestSelection, { tool: "moon", evidence: "workflow ci.yml: moon ci" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps DiffCI's selection when .moon/ is only for builds and tests run plain vitest", () => {
    const build = "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: moon run app:build --affected\n      - run: npx vitest run\n";
    const root = repo({ ".moon/workspace.yml": "projects:\n  - 'apps/*'\n", ".github/workflows/build.yml": build, "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run" } }) });
    try {
      assert.equal(analyzeRepository({ repoPath: root }).nativeTestSelection, undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not delegate on a moon ci step without a moon workspace", () => {
    const root = repo({ ".github/workflows/ci.yml": ciWorkflow, "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run" } }) });
    try {
      assert.equal(analyzeRepository({ repoPath: root }).nativeTestSelection, undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("planner with delegated test selection", () => {
  const tasks: CITaskDefinition[] = [
    { id: "lint", command: "npm run lint", category: "lint", inputPatterns: ["src/**/*.ts"] },
    { id: "test", command: "npm test", category: "test", inputPatterns: ["nothing/**"] },
  ];
  const registry = { all: () => tasks, get: (id: string) => tasks.find((t) => t.id === id), tasksByCategory: (c: string) => tasks.filter((t) => t.category === c), alwaysRunTasks: () => [] };
  const impact = {
    fallbackRequired: false,
    fallbackReasons: [],
    affectedTests: [{ path: "src/a.test.ts" }],
    evidence: [],
    riskSignals: [],
    effectiveGraphConfidence: "COMPLETE",
    analysisStatus: "COMPLETE",
  };
  const delta = { files: [{ path: "src/a.ts" }] };
  const profile = (nativeTestSelection?: object) => ({
    testFilePaths: ["src/a.test.ts", "src/b.test.ts"],
    ...(nativeTestSelection ? { nativeTestSelection } : {}),
  });

  it("leaves tests to the repository's tool and keeps check decisions", () => {
    const native = { tool: "nx", evidence: "nx.json" };
    const plan = new DefaultCIPlanner(registry as never).plan({ delta, impact, profile: profile(native) } as never);

    assert.deepEqual(plan.selectedTests, ["src/a.test.ts", "src/b.test.ts"]);
    assert.deepEqual(plan.skippedTests, []);
    assert.deepEqual(plan.commandSpecs, []);
    assert.equal(plan.commandSynthesis?.status, "NOT_APPLICABLE");
    assert.equal(plan.testSelection?.owner, "REPOSITORY");
    assert.equal(plan.testSelection?.tool, "nx");
    assert.equal(plan.tasks.find((t) => t.id === "test")?.status, "RUN");
    assert.equal(plan.tasks.find((t) => t.id === "lint")?.status, "RUN");
  });

  it("plans its own selection when the caller asks for it (#331)", () => {
    const plan = new DefaultCIPlanner(registry as never).plan({ delta, impact, profile: profile({ tool: "vitest", evidence: "script test: vitest --changed" }), testSelection: "diffci" } as never);
    assert.equal(plan.testSelection, undefined);
    assert.deepEqual(plan.selectedTests, ["src/a.test.ts"]);
    assert.deepEqual(plan.skippedTests, ["src/b.test.ts"]);
  });

  it("still plans its own selection when the repository has none", () => {
    const plan = new DefaultCIPlanner(registry as never).plan({ delta, impact, profile: profile() } as never);
    assert.equal(plan.testSelection, undefined);
    assert.deepEqual(plan.selectedTests, ["src/a.test.ts"]);
    assert.deepEqual(plan.skippedTests, ["src/b.test.ts"]);
  });
});

describe("testSelection override", () => {
  it("reads diffci and repository, and rejects anything else", () => {
    const read = (value: unknown) => readRepositoryConfig("/nonexistent", { diffci: { testSelection: value } });
    assert.equal(read("diffci").testSelection, "diffci");
    assert.equal(read("repository").testSelection, "repository");
    assert.match(read("both").configurationError ?? "", /Invalid testSelection/);
  });
});
