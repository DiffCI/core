import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { parse } from "yaml";

import type { PlannedCheck } from "../../src/client/gate-checks.js";
import { GATE_PLAN_SCHEMA, type GatePlan } from "../../src/client/gate.js";
import { formatStepReport, githubOutput, planSteps, stepReport, type StepPlan } from "../../src/client/plan-steps.js";
import { wireWorkflow } from "../../src/client/wire-steps.js";

const CI = `name: ci
on: [pull_request]
jobs:
  # Lint the sources.
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci
      - name: Lint
        run: npm run lint
      - name: Types
        if: github.event_name == 'pull_request'
        env:
          CI: "true"
        run: npm run typecheck
  test:
    needs: lint
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: [22, 24]
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node }}
      - run: npm ci
      - run: npm test
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run build
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run e2e
  codeql:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run lint
  docs:
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run lint
  tidy:
    if: \${{ always() && github.event_name == 'push' }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run lint
`;

function write(root: string, path: string, contents: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents, "utf8");
}

const check = (id: string, decision: PlannedCheck["decision"], command = `npm run ${id}`): PlannedCheck =>
  ({ id, kind: id === "typecheck" ? "typecheck" : "lint", decision, command, reason: `${id} ${decision.toLowerCase()} reason` });

const gate = (tests: GatePlan["tests"]): GatePlan => ({
  schema: GATE_PLAN_SCHEMA, diffci_version: "test",
  range: { base_sha: "a".repeat(40), head_sha: "b".repeat(40), source: "explicit" },
  analysis: { status: "OBSERVED", mode: "SELECTIVE", fallback_reasons: [] },
  checks: [],
  tests,
});

function stepPlan(dir: string, checks: PlannedCheck[], tests: GatePlan["tests"], mode: "observe" | "enforce" = "observe"): StepPlan {
  return planSteps({ repoPath: dir, plan: gate(tests), mode, workflow: "ci.yml", checksFor: () => checks });
}

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "diffci-wire-steps-"));
  write(dir, "package.json", JSON.stringify({ scripts: { lint: "eslint .", typecheck: "tsc --noEmit", build: "tsc -p .", e2e: "playwright test", test: "node --test" } }));
  write(dir, ".github/workflows/ci.yml", CI);
  return dir;
}

const NARROW = [check("lint", "NARROWED", "npx --no-install eslint src/a.ts"), check("typecheck", "NARROWED", "npx --no-install tsc --noEmit -p src")];
const TESTS = { selection: "selected" as const, reason: "dependency impact", tests_selected: 1, tests_available: 10, selected_commands: ["node --test test/a.test.js"] };

describe("wireWorkflow", () => {
  it("wires the jobs DiffCI can decide and leaves the rest as written, with the reason", () => {
    const dir = fixture();
    try {
      const result = wireWorkflow(CI, stepPlan(dir, NARROW, TESTS).jobs, { cliVersion: "9.9.9" });
      assert.deepEqual(result.wired, ["lint", "test", "docs"]);
      const left = Object.fromEntries(result.left.map((entry) => [entry.job, entry.reason]));
      assert.match(left.build!, /does not plan `npm run build`/);
      assert.match(left.e2e!, /does not plan `npm run e2e`/);
      assert.equal(left.codeql, "security jobs always run");
      assert.match(left.tidy!, /uses a status function/, "always() drops the implicit success(), so it is not combined");
      assert.ok(!("lint" in left) && !("test" in left) && !("docs" in left));

      const wired = parse(result.text) as { jobs: Record<string, any> };
      assert.deepEqual(Object.keys(wired.jobs)[0], "diffci", "the plan job comes first");
      assert.equal(wired.jobs.lint.needs, "diffci");
      assert.equal(wired.jobs.lint.if, "${{ !cancelled() && needs.diffci.outputs.lint != 'false' }}");
      assert.deepEqual(wired.jobs.test.needs, ["lint", "diffci"]);
      assert.equal(wired.jobs.test.if, "${{ !cancelled() && needs.diffci.outputs.test != 'false' && needs.lint.result == 'success' }}",
        "an original need must still have succeeded");
      // A condition without a status function ran only after success(), so it is ANDed in unchanged.
      assert.equal(wired.jobs.docs.if, "${{ !cancelled() && needs.diffci.outputs.docs != 'false' && (github.ref == 'refs/heads/main') }}");
      for (const id of ["build", "e2e", "codeql", "tidy"]) assert.equal(wired.jobs[id].needs === undefined || !String(wired.jobs[id].needs).includes("diffci"), true);
      assert.match(result.text, /# Lint the sources\./, "comments are kept");

      // A narrowable step keeps its own condition and env, and is followed by the narrowed step.
      const types = wired.jobs.lint.steps[5];
      assert.equal(types.if, "${{ (github.event_name == 'pull_request') && needs.diffci.outputs.lint_step_6 == '' }}");
      assert.equal(types.run, "npm run typecheck");
      const narrowedTypes = wired.jobs.lint.steps[6];
      assert.equal(narrowedTypes.name, "Types (DiffCI narrowed)");
      assert.deepEqual(narrowedTypes.env, { CI: "true" });
      assert.equal(narrowedTypes.run, "${{ needs.diffci.outputs.lint_step_6 }}");

      // The plan job copies setup without matrix values and checks out the history.
      const plan = wired.jobs.diffci;
      assert.equal(plan["runs-on"], "ubuntu-latest");
      assert.equal(plan.env.DIFFCI_CLI_VERSION, "9.9.9");
      assert.deepEqual(plan.steps[0].with, { "fetch-depth": 0, "persist-credentials": false });
      assert.equal(plan.steps.at(-1).id, "plan");
      assert.equal(plan.steps.at(-1)["continue-on-error"], true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("names exactly the outputs plan --steps writes for the wired workflow", () => {
    const dir = fixture();
    try {
      const result = wireWorkflow(CI, stepPlan(dir, NARROW, TESTS).jobs, { cliVersion: "9.9.9" });
      write(dir, ".github/workflows/ci.yml", result.text);
      const declared = Object.entries((parse(result.text) as { jobs: { diffci: { outputs: Record<string, string> } } }).jobs.diffci.outputs);

      const narrowed = stepPlan(dir, NARROW, TESTS, "enforce");
      const lines = githubOutput(narrowed);
      for (const [name, value] of declared) {
        const source = /steps\.plan\.outputs\.(\w+) }}/.exec(value)![1]!;
        assert.match(lines, new RegExp(`^${source}(=|<<)`, "m"), `${name} reads ${source}, which plan --steps writes`);
      }
      assert.equal(narrowed.jobs.find((job) => job.job === "lint")!.decision, "narrowed", "the added steps are not unknown work");

      const skipped = stepPlan(dir, [check("lint", "SKIP"), check("typecheck", "SKIP")], { ...TESTS, tests_selected: 0, selected_commands: [] }, "enforce");
      assert.equal(skipped.jobs.find((job) => job.job === "lint")!.should_run, false);
      assert.equal(skipped.jobs.find((job) => job.job === "test")!.should_run, false);
      assert.equal(skipped.jobs.find((job) => job.job === "diffci")!.decision, "run");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("leaves a job unwired when an unwired job needs it, and refuses a wired workflow", () => {
    const dir = fixture();
    try {
      const withDependent = CI.replace("  build:\n    runs-on", "  build:\n    needs: lint\n    runs-on");
      write(dir, ".github/workflows/ci.yml", withDependent);
      const result = wireWorkflow(withDependent, stepPlan(dir, NARROW, TESTS).jobs, { cliVersion: "9.9.9" });
      assert.deepEqual(result.wired, ["test", "docs"]);
      assert.match(result.left.find((entry) => entry.job === "lint")!.reason, /build needs it and is not wired/);
      assert.throws(() => wireWorkflow(result.text, stepPlan(dir, NARROW, TESTS).jobs, { cliVersion: "9.9.9" }), /already has a "diffci" job/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("gives the plan and report jobs a condition every wired job shares, and keeps its comment", () => {
    const dir = fixture();
    try {
      const SWITCHED = `on: [push, pull_request]
jobs:
  lint:
    # Off while GitHub minutes are exhausted.
    if: \${{ vars.OVERFLOW != 'true' || github.event_name == 'pull_request' }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run lint
`;
      write(dir, ".github/workflows/ci.yml", SWITCHED);
      const result = wireWorkflow(SWITCHED, stepPlan(dir, NARROW, TESTS).jobs, { cliVersion: "9.9.9" });
      const wired = parse(result.text) as { jobs: Record<string, any> };
      const condition = "vars.OVERFLOW != 'true' || github.event_name == 'pull_request'";
      assert.equal(wired.jobs.diffci.if, `\${{ ${condition} }}`);
      assert.equal(wired.jobs["diffci-report"].if, `\${{ always() && (${condition}) }}`);
      assert.equal(wired.jobs.lint.if, `\${{ !cancelled() && needs.diffci.outputs.lint != 'false' && (${condition}) }}`);
      assert.match(result.text, /# Off while GitHub minutes are exhausted\.\n\s+if: \$\{\{ !cancelled\(\)/);
      // Different conditions are not shared: the plan job then always runs.
      assert.equal((parse(wireWorkflow(CI, stepPlan(fixture(), NARROW, TESTS).jobs, { cliVersion: "9.9.9" }).text) as any).jobs.diffci.if, undefined);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("adds a report job that runs last whatever happened, without keeping skipped jobs alive", () => {
    const dir = fixture();
    try {
      const result = wireWorkflow(CI, stepPlan(dir, NARROW, TESTS).jobs, { cliVersion: "9.9.9" });
      const wired = parse(result.text) as { jobs: Record<string, any> };
      const report = wired.jobs["diffci-report"];
      assert.deepEqual(report.needs, ["diffci", "lint", "test", "docs"]);
      assert.equal(report.if, "${{ always() }}");
      assert.equal(report.steps[0].env.DIFFCI_NEEDS, "${{ toJSON(needs) }}");
      assert.match(report.steps[0].run, /plan --steps --report$/);
      assert.equal(wired.jobs.diffci.outputs.lint_decision, "${{ steps.plan.outputs.lint }}");
      assert.equal(wired.jobs.diffci.outputs.diffci_mode, "${{ steps.plan.outputs.diffci_mode }}");
      // The report job needs every wired job, but its always() means a skipped job need not run for it.
      write(dir, ".github/workflows/ci.yml", result.text);
      const skipped = stepPlan(dir, [check("lint", "SKIP"), check("typecheck", "SKIP")], { ...TESTS, tests_selected: 0, selected_commands: [] }, "enforce");
      assert.equal(skipped.jobs.find((job) => job.job === "lint")!.decision, "skip");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("stepReport", () => {
  const needs = (mode: string, results: Record<string, [string, string | undefined]>) => ({
    diffci: { result: "success", outputs: { diffci_mode: mode, ...Object.fromEntries(Object.entries(results).flatMap(([job, [, decision]]) => (decision ? [[`${job}_decision`, decision]] : []))) } },
    ...Object.fromEntries(Object.entries(results).map(([job, [result]]) => [job, { result, outputs: {} }])),
  });

  it("calls a skipped job that failed a miss, and a narrowed one that failed in full a possible miss", () => {
    const report = stepReport(needs("observe", {
      lint: ["failure", "skip"], test: ["failure", "narrowed"], types: ["success", "skip"], build: ["success", "run"], "e2e-ui": ["failure", undefined],
    }));
    const outcome = Object.fromEntries(report.jobs.map((job) => [job.job, job.outcome]));
    assert.deepEqual(outcome, { lint: "miss", test: "possible_miss", types: "would_have_saved", build: "ran", "e2e-ui": "unplanned" });
    assert.equal(report.misses, 1);
    assert.equal(report.possible_misses, 1);
    assert.match(formatStepReport(report), /1 miss, 1 possible/);
  });

  it("does not count failures of narrowed or skipped jobs as misses in enforce mode", () => {
    const report = stepReport(needs("enforce", { lint: ["skipped", "skip"], test: ["failure", "narrowed"] }));
    assert.deepEqual(report.jobs.map((job) => job.outcome), ["skipped", "ran"]);
    assert.equal(report.misses + report.possible_misses, 0);
  });

  it("reads job ids with dashes through their output keys", () => {
    const report = stepReport({ diffci: { outputs: { diffci_mode: "observe", unit_tests_decision: "skip" } }, "unit-tests": { result: "failure" } });
    assert.equal(report.jobs[0]!.outcome, "miss");
  });
});
