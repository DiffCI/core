import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { PlannedCheck } from "../../src/client/gate-checks.js";
import { GATE_PLAN_SCHEMA, type GatePlan } from "../../src/client/gate.js";
import { declaredTestScripts, formatStepPlan, githubOutput, nodeTestRunner, outputKey, parseJobShards, planSteps, standalonePackages, type StepPlan } from "../../src/client/plan-steps.js";

function write(root: string, path: string, contents: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents, "utf8");
}

const CI = `name: ci
on: [pull_request]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
      - run: npm ci
      - name: Lint
        run: npm run lint
  types:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: |
          set -euo pipefail
          npm ci
          npm run typecheck
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npm test
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npm run check
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run build
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: some-org/run-e2e@v1
  codeql:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run lint
`;

const DEPLOY = `on: push
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm run lint
  deploy:
    needs: verify
    runs-on: ubuntu-latest
    steps:
      - run: ./deploy.sh
`;

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "diffci-plan-steps-"));
  write(dir, "package.json", JSON.stringify({ scripts: { check: "npm run lint && npm run typecheck", lint: "eslint .", typecheck: "tsc --noEmit", build: "tsc -p .", test: "node --test" } }));
  write(dir, ".github/workflows/ci.yml", CI);
  write(dir, ".github/workflows/deploy.yml", DEPLOY);
  return dir;
}

const check = (id: string, decision: PlannedCheck["decision"], command = `npm run ${id}`): PlannedCheck =>
  ({ id, kind: id === "typecheck" ? "typecheck" : "lint", decision, command, reason: `${id} ${decision.toLowerCase()} reason` });

function gatePlan(fields: Partial<GatePlan> = {}): GatePlan {
  return {
    schema: GATE_PLAN_SCHEMA, diffci_version: "test",
    range: { base_sha: "a".repeat(40), head_sha: "b".repeat(40), source: "explicit" },
    analysis: { status: "OBSERVED", mode: "SELECTIVE", fallback_reasons: [] },
    checks: [],
    tests: { selection: "selected", reason: "dependency impact", tests_selected: 0, tests_available: 10 },
    ...fields,
  };
}

function plan(dir: string, options: { checks: PlannedCheck[]; gate?: GatePlan; mode?: "observe" | "enforce"; workflow?: string; changed?: string[]; shards?: Record<string, number> }): StepPlan {
  return planSteps({
    repoPath: dir, plan: options.gate ?? gatePlan(), mode: options.mode ?? "observe", ...(options.workflow ? { workflow: options.workflow } : {}), ...(options.changed ? { changedPaths: options.changed } : {}),
    ...(options.shards ? { shards: new Map(Object.entries(options.shards)) } : {}),
    checksFor: () => options.checks,
  });
}

const job = (result: StepPlan, id: string) => result.jobs.find((entry) => entry.job === id)!;

describe("planSteps", () => {
  it("does not reuse a recursive Make skip in another directory or environment", () => {
    const dir = repo();
    const saved = process.env.PATH;
    try {
      write(dir, process.platform === "win32" ? "bin/make.CMD" : "bin/make", "");
      write(dir, ".github/workflows/make.yml", `jobs:
  root:
    steps:
      - run: make check
  web:
    defaults:
      run:
        working-directory: web
    steps:
      - run: make check
  other:
    steps:
      - run: make check
        env: { MAKEFLAGS: -B }
`);
      process.env.PATH = join(dir, "bin");
      const options = { checks: [{ ...check("make check", "SKIP", "make check"), recursiveMake: true as const }], workflow: "make.yml" };
      assert.deepEqual(plan(dir, options).jobs.map((j) => j.decision), ["skip", "run", "run"]);
      process.env.PATH = "";
      assert.ok(plan(dir, options).jobs.every((j) => j.decision === "run"));
    } finally {
      if (saved === undefined) delete process.env.PATH; else process.env.PATH = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not take the script `yarn ci` for an install", () => {
    const dir = repo();
    try {
      const steps = (install: string) => `    steps:\n      - run: ${install}\n      - run: npm run lint\n`;
      write(dir, ".github/workflows/yarn.yml", `jobs:\n  script:\n${steps("yarn ci")}  install:\n${steps("yarn install")}`);
      const result = plan(dir, { checks: [check("lint", "SKIP")], workflow: "yarn.yml" });
      assert.equal(job(result, "script").decision, "run");
      assert.equal(job(result, "install").decision, "skip");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("skips jobs whose every check and test step DiffCI would skip, and runs the rest", () => {
    const dir = repo();
    try {
      const result = plan(dir, { checks: [check("lint", "SKIP"), check("typecheck", "SKIP")], workflow: "ci.yml" });
      assert.equal(job(result, "lint").decision, "skip");
      assert.equal(job(result, "types").decision, "skip", "set -euo pipefail and npm ci are setup");
      assert.equal(job(result, "test").decision, "skip");
      assert.match(job(result, "test").reason, /every check and test step is skipped/);
      assert.equal(job(result, "gate").decision, "skip", "npm run check runs the gate's leaves");
      assert.equal(job(result, "build").decision, "run");
      assert.match(job(result, "build").reason, /`npm run build`, which DiffCI does not plan/);
      assert.equal(job(result, "e2e").decision, "run");
      assert.match(job(result, "e2e").reason, /some-org\/run-e2e@v1, which DiffCI does not recognise/);
      assert.equal(job(result, "codeql").decision, "run", "security jobs always run");
      // Observe mode never turns a job off.
      assert.ok(result.jobs.every((entry) => entry.should_run));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("narrows a job when nothing in it runs in full, and gives the narrowed command", () => {
    const dir = repo();
    try {
      const gate = gatePlan({ tests: { selection: "selected", reason: "dependency impact", tests_selected: 2, tests_available: 10, selected_commands: ["node --test test/a.test.js test/b.test.js"] } });
      const result = plan(dir, { gate, checks: [check("lint", "NARROWED", "npx --no-install eslint src/a.ts"), check("typecheck", "RUN")], workflow: "ci.yml", mode: "enforce" });
      assert.equal(job(result, "lint").decision, "narrowed");
      assert.equal(job(result, "lint").steps.at(-1)!.narrowed_command, "npx --no-install eslint src/a.ts");
      assert.equal(job(result, "test").decision, "narrowed");
      assert.match(job(result, "test").reason, /2\/10 test files selected/);
      assert.equal(job(result, "types").decision, "run");
      assert.equal(job(result, "gate").decision, "run", "the gate runs typecheck in full");
      const output = githubOutput(result);
      assert.match(output, /^lint=narrowed$/m);
      assert.match(output, /^lint_should_run=true$/m);
      assert.match(output, /^lint_step_4<<DIFFCI_EOF_lint_4\nnpx --no-install eslint src\/a\.ts\nDIFFCI_EOF_lint_4$/m);
      assert.match(output, /^test_step_3<<DIFFCI_EOF_test_3\nnode --test test\/a\.test\.js test\/b\.test\.js\nDIFFCI_EOF_test_3$/m);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("turns skipped jobs off only in enforce mode, and leaves narrowed commands out in observe", () => {
    const dir = repo();
    try {
      const checks = [check("lint", "NARROWED", "npx --no-install eslint src/a.ts"), check("typecheck", "SKIP")];
      const enforce = plan(dir, { checks, workflow: "ci.yml", mode: "enforce" });
      assert.equal(job(enforce, "types").should_run, false);
      assert.equal(job(enforce, "build").should_run, true);
      assert.match(githubOutput(enforce), /^types_should_run=false$/m);
      const observe = githubOutput(plan(dir, { checks, workflow: "ci.yml" }));
      assert.match(observe, /^diffci_mode=observe$/m);
      assert.match(observe, /^types=skip$/m);
      assert.match(observe, /^types_should_run=true$/m);
      assert.doesNotMatch(observe, /_step_/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("runs a job that a running job needs, because GitHub would skip the dependent too", () => {
    const dir = repo();
    try {
      const result = plan(dir, { checks: [check("lint", "SKIP")], workflow: ".github/workflows/deploy.yml", mode: "enforce" });
      assert.equal(job(result, "deploy").decision, "run");
      assert.equal(job(result, "verify").decision, "run");
      assert.match(job(result, "verify").reason, /deploy needs it/);
      assert.equal(job(result, "verify").should_run, true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("runs every job when the change could not be analysed", () => {
    const dir = repo();
    try {
      const gate = gatePlan({ analysis: { status: "ERROR", reason: "no merge base", fallback_reasons: [] } });
      const result = plan(dir, { gate, checks: [check("lint", "SKIP")], mode: "enforce" });
      assert.ok(result.jobs.length > 0);
      assert.ok(result.jobs.every((entry) => entry.decision === "run" && entry.should_run));
      assert.match(job(result, "lint").reason, /could not be analysed \(no merge base\)/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("runs every job when a selective global risk reaches the persisted gate plan", () => {
    const dir = repo();
    try {
      const gate = gatePlan({ analysis: {
        status: "OBSERVED", mode: "SELECTIVE", fallback_reasons: [], global_risk_signals: ["DEPENDENCY_MANIFEST"],
      } });
      const result = plan(dir, { gate, checks: [check("lint", "SKIP"), check("typecheck", "SKIP")], mode: "enforce" });
      assert.ok(result.jobs.length > 0);
      assert.ok(result.jobs.every((entry) => entry.decision === "run" && entry.should_run));
      assert.match(job(result, "test").reason, /DEPENDENCY_MANIFEST/);

      // Steps DiffCI would otherwise narrow run in full too: enforce mode gets no narrowed command for them.
      const narrowable = gatePlan({
        analysis: { status: "OBSERVED", mode: "SELECTIVE", fallback_reasons: [], global_risk_signals: ["DEPENDENCY_MANIFEST"] },
        tests: { selection: "selected", reason: "dependency impact", tests_selected: 1, tests_available: 10, selected_commands: ["node --test test/a.test.js"] },
      });
      const forced = plan(dir, { gate: narrowable, checks: [check("lint", "NARROWED", "npx --no-install eslint src/a.ts")], mode: "enforce" });
      assert.ok(forced.jobs.every((entry) => entry.steps.every((step) => step.narrowed_command === undefined)));
      assert.equal(job(forced, "lint").steps.find((step) => step.index === 4)?.decision, "run");
      assert.doesNotMatch(githubOutput(forced), /_step_\d+<</);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("runs a step whose script needs a shell DiffCI does not model", () => {
    const dir = repo();
    try {
      write(dir, ".github/workflows/ci.yml", `jobs:\n  lint:\n    steps:\n      - run: |\n          if [ -n "$CI" ]; then npm run lint; fi\n  matrix:\n    steps:\n      - run: npm run lint -- \${{ matrix.dir }}\n`);
      const result = plan(dir, { checks: [check("lint", "SKIP")], workflow: "ci.yml" });
      assert.equal(job(result, "lint").decision, "run");
      assert.equal(job(result, "matrix").decision, "run");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // Core's own CI (2027-01-01): `npm run typecheck` in packages/diffci-cli was decided by the root typecheck.
  const FOLDERS = `jobs:
  root:
    steps:
      - run: npm run lint
        working-directory: ./
  step:
    steps:
      - run: npm ci
        working-directory: packages/cli
      - run: npm run lint
        working-directory: packages/cli
      - run: npm test
        working-directory: ./packages/cli/
  default:
    defaults: { run: { working-directory: packages/cli } }
    steps:
      - run: npm run build
  expression:
    steps:
      - run: npm run lint
        working-directory: \${{ matrix.dir }}
  outside:
    steps:
      - run: npm run lint
        working-directory: packages/cli/../..
  other:
    steps:
      - run: npm run lint
        working-directory: packages/other
  publish:
    steps:
      - run: npm run publish:npm
        working-directory: packages/cli
  tool:
    steps:
      - run: ./check.sh
        working-directory: packages/cli
`;

  function folderRepo(declaration: unknown = { folder: "packages/cli", reads: ["docs/schemas/**"], because: "installs a pinned release" }): string {
    const dir = repo();
    write(dir, ".github/workflows/folders.yml", FOLDERS);
    write(dir, "packages/cli/package.json", JSON.stringify({ dependencies: { core: "git+https://example.com/core.git#abc" } }));
    write(dir, "packages/cli/package-lock.json", "{}");
    write(dir, "diffci.json", JSON.stringify({ standalonePackages: [declaration] }));
    return dir;
  }
  const folderPlan = (dir: string, changed?: string[], gate?: GatePlan) =>
    plan(dir, { checks: [check("lint", "SKIP")], workflow: "folders.yml", mode: "enforce", ...(changed ? { changed } : {}), ...(gate ? { gate } : {}) });

  it("never decides a step in a subfolder by the root package's checks", () => {
    const dir = folderRepo();
    try {
      rmSync(join(dir, "diffci.json"));
      const result = folderPlan(dir, ["src/a.ts"]);
      assert.equal(job(result, "root").decision, "skip", "./ is the root");
      for (const id of ["step", "default", "expression", "outside", "other", "publish", "tool"]) assert.equal(job(result, id).decision, "run", id);
      assert.match(job(result, "step").reason, /step 2 runs `npm run lint` in packages\/cli, which DiffCI does not plan/);
      assert.match(job(result, "expression").reason, /a folder the workflow does not name plainly/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("skips a declared standalone package the change does not touch", () => {
    const dir = folderRepo();
    try {
      const result = folderPlan(dir, ["src/a.ts", "packages/cli-extra/a.ts"]);
      assert.equal(job(result, "step").decision, "skip");
      assert.match(job(result, "step").steps.at(-1)!.reason, /npm test in packages\/cli: .*installs a pinned release/);
      assert.equal(job(result, "default").decision, "skip", "any package script, a build too");
      for (const id of ["expression", "outside", "other", "publish", "tool"]) assert.equal(job(result, id).decision, "run", id);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("runs a standalone package when its folder, a file it reads, the workflow or the declaration changed, or the paths are unknown", () => {
    const dir = folderRepo();
    try {
      for (const path of ["packages/cli/src/a.ts", "docs/schemas/v1/plan.json", ".github/workflows/folders.yml", "diffci.json"]) {
        const result = folderPlan(dir, ["src/a.ts", path]);
        assert.equal(job(result, "step").decision, "run", path);
        assert.ok(job(result, "step").reason.includes(`${path} changed`), path);
      }
      assert.equal(job(folderPlan(dir), "step").decision, "run");
      const unanalysed = gatePlan({ analysis: { status: "ERROR", reason: "no base", fallback_reasons: [] } });
      assert.equal(job(folderPlan(dir, ["src/a.ts"], unanalysed), "step").decision, "run");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("ignores a standalone declaration the files contradict", () => {
    const valid = { folder: "packages/cli", because: "x" };
    const count = (declaration: unknown, change?: (dir: string) => void): number => {
      const dir = folderRepo(declaration);
      try { change?.(dir); return standalonePackages(dir).size; } finally { rmSync(dir, { recursive: true, force: true }); }
    };
    assert.equal(count(valid), 1);
    for (const bad of [{ folder: "packages/cli" }, { ...valid, folder: "." }, { ...valid, folder: "../cli" }, { ...valid, folder: "packages/none" }, { ...valid, reads: "docs/**" }, { ...valid, reads: [1] }, "packages/cli", null]) {
      assert.equal(count(bad), 0, JSON.stringify(bad));
    }
    assert.equal(count(valid, (dir) => rmSync(join(dir, "packages/cli/package-lock.json"))), 0, "no lockfile of its own");
    for (const spec of ["file:../..", "workspace:*", "link:../core", "../core"]) {
      assert.equal(count(valid, (dir) => write(dir, "packages/cli/package.json", JSON.stringify({ devDependencies: { core: spec } }))), 0, spec);
    }
    assert.equal(count(valid, (dir) => write(dir, "package.json", JSON.stringify({ workspaces: ["apps/*"] }))), 0, "a repository with workspaces");
    assert.equal(count(valid, (dir) => write(dir, "pnpm-workspace.yaml", "packages: []\n")), 0);
  });

  it("takes a version check for setup, and not a command that changes the version", () => {
    const dir = repo();
    try {
      write(dir, ".github/workflows/version.yml", "jobs:\n  shows:\n    steps:\n      - run: cargo --version\n      - run: npm run lint\n  bumps:\n    steps:\n      - run: npm version patch\n      - run: npm run lint\n");
      const result = plan(dir, { checks: [check("lint", "SKIP")], workflow: "version.yml" });
      assert.equal(job(result, "shows").decision, "skip");
      assert.equal(job(result, "bumps").decision, "run");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("names outputs GitHub can read", () => {
    assert.equal(outputKey("unit-tests (node 22)"), "unit_tests__node_22_");
  });

  // DentalPresence dpj1 (2026-12-06): the full suite ran as `npm run ci:evidence -- --out …` and the D1 suites as a
  // `tsx --test` glob script, so 0 of 80 job decisions could skip or narrow.
  const WRAPPED = `jobs:
  full:
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - name: Full test suite with evidence
        run: npm run ci:evidence -- --out "$RUNNER_TEMP/full.json"
  d1:
    steps:
      - uses: actions/checkout@v4
      - run: npm run test:d1
`;

  function wrappedRepo(declare: boolean): string {
    const dir = mkdtempSync(join(tmpdir(), "diffci-plan-steps-wrapped-"));
    write(dir, "package.json", JSON.stringify({ scripts: {
      test: "node --test test/*.test.js",
      "ci:evidence": "node scripts/full-evidence.mjs",
      "test:d1": "tsx --conditions react-server --import ./scripts/d1-preload.mjs --test \"scripts/d1-*.test.ts\"",
    } }));
    if (declare) write(dir, "diffci.json", JSON.stringify({ testScripts: [{ script: "ci:evidence", because: "runs npm test and records evidence" }] }));
    write(dir, ".github/workflows/ci.yml", WRAPPED);
    write(dir, "scripts/d1-preload.mjs", "");
    write(dir, "scripts/d1-a.test.ts", "");
    write(dir, "scripts/d1-b.test.ts", "");
    write(dir, "scripts/other.test.ts", "");
    return dir;
  }

  it("plans a declared test-command wrapper like npm test, arguments included", () => {
    const dir = wrappedRepo(true);
    try {
      const none = plan(dir, { checks: [], workflow: "ci.yml", gate: gatePlan({ tests: { selection: "selected", reason: "dependency impact", tests_selected: 0, tests_available: 10, affected_tests: [] } }) });
      assert.equal(job(none, "full").decision, "skip");
      assert.match(job(none, "full").steps.at(-1)!.reason, /declared test command: runs npm test and records evidence\): no test is affected/);
      const some = plan(dir, { checks: [], workflow: "ci.yml", mode: "enforce", gate: gatePlan({ tests: { selection: "selected", reason: "dependency impact", tests_selected: 2, tests_available: 10, selected_commands: ["node --test test/a.test.js"], affected_tests: ["test/a.test.js"] } }) });
      assert.equal(job(some, "full").decision, "narrowed");
      assert.equal(job(some, "full").steps.at(-1)!.narrowed_command, "node --test test/a.test.js");
      const full = plan(dir, { checks: [], workflow: "ci.yml", gate: gatePlan({ analysis: { status: "OBSERVED", mode: "FULL", fallback_reasons: ["x"] }, tests: { selection: "full", reason: "lockfile changed", tests_selected: 10, tests_available: 10 } }) });
      assert.equal(job(full, "full").decision, "run");
      assert.match(job(full, "full").reason, /lockfile changed/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("runs an undeclared wrapper, and ignores a declaration without a reason", () => {
    const dir = wrappedRepo(false);
    try {
      const result = plan(dir, { checks: [], workflow: "ci.yml", gate: gatePlan({ tests: { selection: "selected", reason: "dependency impact", tests_selected: 0, tests_available: 10, affected_tests: [] } }) });
      assert.equal(job(result, "full").decision, "run");
      assert.match(job(result, "full").reason, /npm run ci:evidence -- --out .*, which DiffCI does not plan/);
      write(dir, "diffci.json", JSON.stringify({ testScripts: [{ script: "ci:evidence" }, "test", { script: "a b", because: "x" }] }));
      assert.equal(declaredTestScripts(dir).size, 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("narrows a node/tsx --test glob script to the affected tests it matches, and skips it when none is", () => {
    const dir = wrappedRepo(true);
    try {
      const selected = (affected: string[]) => gatePlan({ tests: { selection: "selected", reason: "dependency impact", tests_selected: 0, tests_available: 10, affected_tests: affected } });
      const one = plan(dir, { checks: [], workflow: "ci.yml", mode: "enforce", gate: selected(["scripts/d1-b.test.ts", "scripts/other.test.ts"]) });
      assert.equal(job(one, "d1").decision, "narrowed");
      assert.match(job(one, "d1").reason, /1\/2 test files scripts\/d1-\*\.test\.ts matches are affected/);
      assert.equal(job(one, "d1").steps.at(-1)!.narrowed_command,
        "npx --no-install tsx --conditions react-server --import ./scripts/d1-preload.mjs --test scripts/d1-b.test.ts");
      const none = plan(dir, { checks: [], workflow: "ci.yml", gate: selected(["scripts/other.test.ts"]) });
      assert.equal(job(none, "d1").decision, "skip");
      assert.match(job(none, "d1").steps.at(-1)!.reason, /none of the 2 test files scripts\/d1-\*\.test\.ts matches is affected/);
      const all = plan(dir, { checks: [], workflow: "ci.yml", mode: "enforce", gate: selected(["scripts/d1-a.test.ts", "scripts/d1-b.test.ts"]) });
      assert.equal(job(all, "d1").decision, "run", "every matched file affected: the script runs as written");
      assert.match(job(all, "d1").steps.at(-1)!.reason, /all 2 test files scripts\/d1-\*\.test\.ts matches are affected/);
      // A FULL analysis, or a plan from an engine without affected_tests, leaves the script to run.
      const full = plan(dir, { checks: [], workflow: "ci.yml", gate: gatePlan({ analysis: { status: "OBSERVED", mode: "FULL", fallback_reasons: ["x"] }, tests: { selection: "full", reason: "x", tests_selected: 10, tests_available: 10 } }) });
      assert.equal(job(full, "d1").decision, "run");
      const old = plan(dir, { checks: [], workflow: "ci.yml", gate: gatePlan() });
      assert.equal(job(old, "d1").decision, "run");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("counts the shards a job needs from the files its own step runs, not the package's test command", () => {
    const dir = wrappedRepo(true);
    try {
      const d1 = (n: number) => `scripts/d1-${String(n).padStart(2, "0")}.test.ts`;
      rmSync(join(dir, "scripts/d1-a.test.ts"));
      rmSync(join(dir, "scripts/d1-b.test.ts"));
      for (let n = 1; n <= 30; n += 1) write(dir, d1(n), "");
      // The package's test command selects 1 of 100 files, which alone would be one shard.
      const counted = (affected: number, mode: "observe" | "enforce" = "enforce") => job(plan(dir, {
        checks: [], workflow: "ci.yml", mode, shards: { d1: 3 },
        gate: gatePlan({ tests: { selection: "selected", reason: "dependency impact", tests_selected: 1, tests_available: 100, selected_commands: ["node --test test/a.test.js"], affected_tests: Array.from({ length: affected }, (_, index) => d1(index + 1)) } }),
      }), "d1").shards!;
      assert.deepEqual([1, 10, 11, 20, 21, 29].map((affected) => counted(affected).shards), [1, 1, 2, 2, 3, 3]);
      assert.equal(counted(11).reason, "11 of 30 test files");
      assert.deepEqual(counted(30), { shards: 3, max: 3, reason: "the job runs in full" });
      assert.equal(counted(0).shards, 3, "a skipped job that starts anyway runs in full");
      assert.deepEqual(counted(1, "observe"), { shards: 3, max: 3, reason: "observe mode runs the job in full" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps every shard when the change cannot be analysed or a narrowed step is not a counted test run", () => {
    const dir = wrappedRepo(true);
    try {
      write(dir, ".github/workflows/mixed.yml", "jobs:\n  mixed:\n    steps:\n      - run: npm run lint\n      - run: npm test\n  tests:\n    steps:\n      - run: npm test\n");
      const lint: PlannedCheck = { id: "lint", command: "npm run lint", decision: "NARROWED", reason: "changed files only" } as PlannedCheck;
      const tests: GatePlan["tests"] = { selection: "selected", reason: "dependency impact", tests_selected: 2, tests_available: 10, selected_commands: ["node --test test/a.test.js test/b.test.js"] };
      const mixed = plan(dir, { checks: [lint], workflow: "mixed.yml", mode: "enforce", shards: { mixed: 4, tests: 4 }, gate: gatePlan({ tests }) });
      assert.equal(job(mixed, "mixed").decision, "narrowed");
      assert.deepEqual(job(mixed, "mixed").shards, { shards: 4, max: 4, reason: "a narrowed step is not a test run DiffCI can count" });
      assert.deepEqual(job(mixed, "tests").shards, { shards: 1, max: 4, reason: "2 of 10 test files" });
      const output = githubOutput(mixed);
      assert.match(output, /^mixed_shards=\[1,2,3,4\]\nmixed_shard_total=4$/m);
      assert.match(output, /^tests_shards=\[1\]\ntests_shard_total=1$/m);
      assert.match(formatStepPlan(mixed), /#tests: narrowed .*\n    1 of 4 shards: 2 of 10 test files/);
      const unread = plan(dir, { checks: [], workflow: "mixed.yml", mode: "enforce", shards: { tests: 4 }, gate: gatePlan({ analysis: { status: "ERROR", reason: "x", fallback_reasons: [] } }) });
      assert.equal(job(unread, "tests").shards!.shards, 4);
      const risky = plan(dir, { checks: [], workflow: "mixed.yml", mode: "enforce", shards: { tests: 4 }, gate: gatePlan({ analysis: { status: "OBSERVED", mode: "SELECTIVE", fallback_reasons: [], global_risk_signals: ["INFRASTRUCTURE_GLOBAL"] }, tests }) });
      assert.equal(job(risky, "tests").shards!.shards, 4);
      assert.equal(job(risky, "mixed").shards, undefined, "only the jobs that were named");
      assert.doesNotMatch(githubOutput(risky), /^mixed_shard/m);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("reads --shards as job=max pairs only", () => {
    assert.deepEqual([...parseJobShards("d1-tests=3, unit=6")!], [["d1-tests", 3], ["unit", 6]]);
    for (const wrong of ["", "3", "d1", "d1=", "d1=0", "d1=257", "d1=1.5", "d1=3,d1=4", "d1=3,"]) assert.equal(parseJobShards(wrong), undefined, wrong);
  });

  it("reads only plain node/tsx --test calls over test-file globs", () => {
    assert.deepEqual(nodeTestRunner("node --test --test-reporter spec 'test/**/*.test.mjs'"), { program: "node", options: ["--test", "--test-reporter", "spec"], patterns: ["test/**/*.test.mjs"] });
    assert.equal(nodeTestRunner("node --test test/"), undefined, "a directory is not a test-file glob");
    assert.equal(nodeTestRunner("node --test a.test.js && node b.js"), undefined, "shell syntax");
    assert.equal(nodeTestRunner("tsx --unknown value --test a.test.ts"), undefined, "an unknown flag's value is not placed");
    assert.equal(nodeTestRunner("vitest run a.test.ts"), undefined);
    assert.equal(nodeTestRunner("node a.test.js"), undefined, "not the test runner");
  });
});

describe("diffci plan --steps", () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT" && !name.startsWith("GITHUB_") && name !== "CI")), DO_NOT_TRACK: "1" };
  const cli = (args: string[]) => spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "src", "client", "cli.ts"), "plan", "--steps", ...args], { cwd: ROOT, encoding: "utf8", env });

  it("writes job decisions and a narrowed test command to the output file, and never fails the build", { timeout: 300_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-plan-steps-cli-"));
    try {
      git(dir, "init", "--quiet");
      git(dir, "config", "user.email", "test@diffci.local");
      git(dir, "config", "user.name", "Test");
      git(dir, "config", "core.autocrlf", "false");
      write(dir, "package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { lint: "eslint src", test: "node --test" } }));
      write(dir, "tsconfig.json", JSON.stringify({ compilerOptions: { allowJs: true, module: "NodeNext", moduleResolution: "NodeNext" }, include: ["src", "test"] }));
      write(dir, "src/a.js", "export const a = () => 1;\n");
      write(dir, "src/b.js", "export const b = () => 2;\n");
      write(dir, "test/a.test.js", "import test from 'node:test'; import { a } from '../src/a.js'; test('a', () => a());\n");
      write(dir, "test/b.test.js", "import test from 'node:test'; import { b } from '../src/b.js'; test('b', () => b());\n");
      write(dir, ".github/workflows/ci.yml", "on: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci\n      - run: npm test\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run build\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "initial");
      const base = git(dir, "rev-parse", "HEAD");
      write(dir, "src/a.js", "export const a = () => 3;\n");
      git(dir, "commit", "--quiet", "-am", "change a");
      const out = `${dir}.out`;
      const run = cli(["--repo", dir, "--base", base, "--format", "github-output", "--mode", "enforce", "--out", out]);
      assert.equal(run.status, 0, run.stderr);
      const output = readFileSync(out, "utf8");
      rmSync(out, { force: true });
      assert.match(output, /^diffci_analysis=OBSERVED$/m);
      assert.match(output, /^test=narrowed$/m);
      assert.match(output, /^test_step_3<<DIFFCI_EOF_test_3\nnode --test test\/a\.test\.js\nDIFFCI_EOF_test_3$/m);
      assert.match(output, /^build=run$/m);
      assert.match(run.stderr, /#build: run - step 1 runs `npm run build`, which DiffCI does not plan/);

      // The same plan with the test job's shard count, in both spellings, and a wrong one.
      for (const flag of [["--shards", "test=2"], ["--shards=test=2"]]) {
        const sharded = cli(["--repo", dir, "--base", base, "--format", "github-output", "--mode", "enforce", "--out", out, ...flag]);
        assert.equal(sharded.status, 0, sharded.stderr);
        assert.match(readFileSync(out, "utf8"), /^test_shards=\[1\]\ntest_shard_total=1$/m);
        rmSync(out, { force: true });
      }
      assert.match(cli(["--repo", dir, "--base", base, "--shards", "tset=2"]).stderr, /the workflow has no job tset/);
      assert.equal(cli(["--repo", dir, "--base", base, "--shards", "2"]).status, 2);

      // plan --shards, on the same change: one of the two test files is selected.
      const shards = (args: string[]) => spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "src", "client", "cli.ts"), "plan", "--shards", ...args, "--repo", dir], { cwd: ROOT, encoding: "utf8", env });
      const counted = shards(["4", "--base", base, "--format", "github-output", "--out", out]);
      assert.equal(counted.status, 0, counted.stderr);
      assert.equal(readFileSync(out, "utf8"), "shards=[1]\nshard_total=1\n");
      rmSync(out, { force: true });
      assert.match(counted.stderr, /1 of 4 jobs: 1 of 2 test files/);
      const unplanned = shards(["4", "--base", "no-such-commit", "--format", "json"]);
      assert.equal(unplanned.status, 0, unplanned.stderr);
      assert.equal(JSON.parse(unplanned.stdout).shards, 4);
      assert.equal(shards(["0"]).status, 2);

      const refused = cli(["--repo", dir, "--base", "no-such-commit", "--format", "json"]);
      assert.equal(refused.status, 0, refused.stderr);
      const plan = JSON.parse(refused.stdout) as StepPlan;
      assert.notEqual(plan.analysis.status, "OBSERVED");
      assert.ok(plan.jobs.every((entry) => entry.decision === "run" && entry.should_run));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

it("prints CI jobs the pull request cannot exercise", () => {
  const output = formatStepPlan({
    schema: "diffci.step-plan.v1", mode: "observe", jobs: [],
    analysis: {
      status: "OBSERVED", fallback_reasons: [],
      ci_config_findings: [{
        workflow: ".github/workflows/nightly.yml", job: "nightly", trigger: "schedule",
        message: 'ci-config: job "nightly.yml / nightly" runs only on schedule; this PR does not exercise it',
        dispatch_command: "gh workflow run nightly.yml --ref <branch>",
      }],
    },
  });
  assert.match(output, /runs only on schedule/);
  assert.match(output, /gh workflow run nightly\.yml --ref <branch>/);
});

it("carries the change plan's build and deploy decisions into the JSON and text step plans (#346, #347)", () => {
  const dir = repo();
  try {
    const build: NonNullable<GatePlan["build"]> = [
      { target: "Dockerfile", kind: "dockerfile", decision: "reuse", reason: "no file the image build reads changed", key: "f".repeat(64), evidence: [], input_files: 3 },
      { target: "next.config.mjs", kind: "next", decision: "build", reason: "DiffCI cannot say what this build reads: no Next.js app or pages directory was found", evidence: ["x"] },
    ];
    const deploy: NonNullable<GatePlan["deploy"]> = { environment: "production", targets: [
      { id: "Dockerfile", kind: "dockerfile", config: "Dockerfile", decision: "reuse", reason: "promote the previous image", build_key: "f".repeat(64), evidence: [] },
    ] };
    const result = plan(dir, { checks: [], gate: gatePlan({ build, deploy }) });
    assert.deepEqual(result.build, build);
    assert.deepEqual(result.deploy, deploy);
    const text = formatStepPlan(result);
    assert.match(text, /\n {2}build Dockerfile: reuse \(key f{16}\) - no file the image build reads changed/);
    assert.match(text, /\n {2}build next\.config\.mjs: build - DiffCI cannot say/);
    assert.match(text, /\n {2}deploy Dockerfile \(production\): reuse - promote the previous image/);
    // A plan without targets has neither field, as before.
    const bare = plan(dir, { checks: [] });
    assert.equal("build" in bare, false);
    assert.equal("deploy" in bare, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("examples/github-actions-step-plan.yml", () => {
  it("lets DiffCI skip its own wired jobs: the narrowed-command steps do not count as unknown work", () => {
    const dir = repo();
    try {
      const example = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../../examples/github-actions-step-plan.yml"), "utf8");
      write(dir, ".github/workflows/ci.yml", example);
      const skipped = plan(dir, { checks: [check("lint", "SKIP")], workflow: "ci.yml", mode: "enforce" });
      assert.equal(job(skipped, "diffci").decision, "run");
      assert.equal(job(skipped, "lint").decision, "skip");
      assert.equal(job(skipped, "test").decision, "skip");
      assert.equal(job(skipped, "build").decision, "run");
      // The step numbers the example's outputs name are the ones DiffCI writes.
      const gate = gatePlan({ tests: { selection: "selected", reason: "dependency impact", tests_selected: 1, tests_available: 10, selected_commands: ["node --test test/a.test.js"] } });
      const narrowed = githubOutput(plan(dir, { gate, checks: [check("lint", "NARROWED", "npx --no-install eslint src/a.ts")], workflow: "ci.yml", mode: "enforce" }));
      for (const name of ["lint_step_4", "test_step_4"]) {
        assert.match(narrowed, new RegExp(`^${name}<<`, "m"));
        assert.match(example, new RegExp(`steps\\.plan\\.outputs\\.${name} }}`));
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
