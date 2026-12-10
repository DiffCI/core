// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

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
