import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatGateSummary, gateExitCode, periodicFullRun, planGate, runGate, type GateOptions } from "../../src/client/gate.js";
import type { ObservationReport } from "../../src/client/report.js";
import type { CommandMeasurement } from "../../src/client/verify-savings.js";

/** A repository whose last commit changes one source file: lint narrows to it, the docs check skips. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "diffci-gate-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, encoding: "utf8" }).trim();
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    scripts: { check: "npm run lint && node scripts/docs.mjs", lint: "eslint \"src/**/*.ts\"", test: "node --test" },
  }));
  writeFileSync(join(dir, "eslint.config.mjs"), "export default [];");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "docs", "guide.md"), "x\n");
  writeFileSync(join(dir, "scripts", "docs.mjs"), "import { readFileSync } from \"node:fs\";\nreadFileSync(\"docs/guide.md\");\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 2;\n");
  git("commit", "-qam", "code");
  return { dir, base, head: git("rev-parse", "HEAD") };
}

function measurement(command: string, exitCode: number, wallMs: number): CommandMeasurement {
  return { command, exitCode, signal: null, timedOut: false, startedAt: "", finishedAt: "", wallMs, stdoutTail: "", stderrTail: "" };
}

function options(repo: ReturnType<typeof fixture>, failing: (command: string) => boolean, extra: Partial<GateOptions> = {}) {
  const ran: string[] = [];
  const durations: Record<string, number> = { "npm run lint": 4000, "node scripts/docs.mjs": 2000, "npm test": 10_000 };
  const opts: GateOptions = {
    repoPath: repo.dir, env: {}, version: "test", timeoutMs: 600_000, tailBytes: 0,
    run: (command) => { ran.push(command); return measurement(command, failing(command) ? 1 : 0, durations[command] ?? 1000); },
    analyse: async () => ({
      status: "OBSERVED",
      commitRange: { baseSha: repo.base, headSha: repo.head, source: "explicit" },
      timings: { totalMs: 500 },
      result: { mode: "SELECTIVE", selectedTests: ["src/a.test.js"], totalTestCount: 4, fallbackReasons: [], proposedCommands: ["node --test src/a.test.js"] },
    }) as unknown as ObservationReport,
    ...extra,
  };
  return { opts, ran };
}

test("a passing build runs the full gate once and estimates what DiffCI would have saved", async () => {
  const repo = fixture();
  try {
    const { opts, ran } = options(repo, () => false);
    const report = await runGate(opts);
    assert.deepEqual(ran, ["npm run lint", "node scripts/docs.mjs", "npm test"]);
    assert.deepEqual(report.checks.map((c) => [c.id, c.decision]), [["lint", "NARROWED"], ["check[2]", "SKIP"]]);
    assert.equal(report.checks[0]!.narrowed_command, "npx --no-install eslint src/a.ts");
    assert.equal(report.tests?.selection, "selected");
    assert.equal(gateExitCode(report), 0);
    // Full 16s; DiffCI: 0.5s analysis + 4s lint (narrowed, counted at full time) + 10s * 1/4 tests.
    assert.deepEqual(report.summary, { full_ms: 16_000, diffci_ms: 7000, saved_ms: 9000, basis: "estimated", misses: [] });
    assert.match(formatGateSummary(report), /would save 9\.0s/);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("--measure-selected times DiffCI's own steps instead of estimating", async () => {
  const repo = fixture();
  try {
    const { opts, ran } = options(repo, () => false, { measureSelected: true });
    const report = await runGate(opts);
    assert.deepEqual(ran.slice(3), ["npx --no-install eslint src/a.ts", "node --test src/a.test.js"]);
    assert.equal(report.summary.basis, "measured");
    assert.equal(report.summary.diffci_ms, 500 + 1000 + 1000);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("a failing step DiffCI would have skipped or narrowed away is a miss, and the build still fails", async () => {
  const repo = fixture();
  try {
    const { opts, ran } = options(repo, (command) => command === "node scripts/docs.mjs" || command === "npm run lint");
    const report = await runGate(opts);
    assert.equal(gateExitCode(report), 1);
    assert.deepEqual(report.summary.misses, ["lint", "check[2]"]);
    assert.ok(ran.includes("npx --no-install eslint src/a.ts"), "the narrowed lint reran to attribute the failure");
    assert.match(formatGateSummary(report), /MISSES: lint, check\[2\]/);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("a test failure the selection also catches is not a miss", async () => {
  const repo = fixture();
  try {
    const { opts } = options(repo, (command) => command === "npm test" || command.includes("--test"));
    const report = await runGate(opts);
    assert.equal(report.tests?.full.status, "failed");
    assert.equal(report.tests?.selected?.status, "failed");
    assert.equal(report.tests?.missed, false);
    assert.deepEqual(report.summary.misses, []);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("--only runs one half of the gate, for builds with separate check and test stages", async () => {
  const repo = fixture();
  try {
    const checksOnly = options(repo, () => false, { only: "checks" });
    const checks = await runGate(checksOnly.opts);
    assert.deepEqual(checksOnly.ran, ["npm run lint", "node scripts/docs.mjs"]);
    assert.equal(checks.tests, undefined);
    assert.equal(checks.only, "checks");
    assert.equal(checks.summary.full_ms, 6000);

    const testsOnly = options(repo, (command) => command === "npm test", { only: "tests", tests: "npm test" });
    const tests = await runGate(testsOnly.opts);
    assert.deepEqual(testsOnly.ran, ["npm test", "node --test src/a.test.js"]);
    assert.deepEqual(tests.checks, []);
    assert.equal(tests.gate.reason, "failed: tests");
    assert.equal(gateExitCode(tests), 1);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

const enforceOn = {
  mode: "enforce" as const,
  env: { DIFFCI_ENFORCE: "on" },
  decideEnforcement: () => ({ policy: "enforce" as const, policy_version: 1 as const, fired_fallback: null, detail: "every enforce check passed" }),
};

test("enforce mode runs the plan: narrowed lint, no skipped check, selected tests, and records why", async () => {
  const repo = fixture();
  try {
    const { opts, ran } = options(repo, () => false, { ...enforceOn, fullEvery: 0 });
    const report = await runGate(opts);
    assert.deepEqual(ran, ["npx --no-install eslint src/a.ts", "node --test src/a.test.js"]);
    assert.equal(report.mode, "enforce");
    assert.equal(report.enforcement?.applied, true);
    assert.deepEqual(report.enforcement?.skipped.map((entry) => entry.id), ["check[2]"]);
    assert.ok(report.enforcement?.skipped[0]!.reason);
    assert.deepEqual(report.enforcement?.narrowed.map((entry) => [entry.id, entry.command]), [["lint", "npx --no-install eslint src/a.ts"]]);
    assert.equal(report.tests?.executed, "selected");
    assert.equal(gateExitCode(report), 0);
    assert.match(formatGateSummary(report), /skip check\[2\] - /);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("enforce mode fails the build on a failing narrowed check or selected test", async () => {
  const repo = fixture();
  try {
    const narrowed = await runGate(options(repo, (command) => command.includes("eslint"), { ...enforceOn, fullEvery: 0 }).opts);
    assert.equal(gateExitCode(narrowed), 1);
    assert.equal(narrowed.gate.reason, "failed: lint");
    const selected = await runGate(options(repo, (command) => command.includes("--test"), { ...enforceOn, fullEvery: 0 }).opts);
    assert.equal(gateExitCode(selected), 1);
    assert.equal(selected.gate.reason, "failed: tests");
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("enforce mode runs the full gate when anything is unknown, and on the periodic full run", async () => {
  const repo = fixture();
  try {
    const full = ["npm run lint", "node scripts/docs.mjs", "npm test"];
    const unanalysed = options(repo, () => false, {
      ...enforceOn, fullEvery: 0,
      analyse: async () => ({ status: "ERROR", reason: "no history" }) as unknown as ObservationReport,
    });
    const first = await runGate(unanalysed.opts);
    assert.deepEqual(unanalysed.ran, full);
    assert.equal(first.enforcement?.applied, false);
    assert.match(first.enforcement?.reason ?? "", /not analysed/);

    const unusable = options(repo, () => false, { ...enforceOn, fullEvery: 0, plan: { schema: "x" }, expectHead: repo.head });
    const second = await runGate(unusable.opts);
    assert.deepEqual(unusable.ran, full);
    assert.match(second.enforcement?.reason ?? "", /not usable/);

    const periodic = options(repo, () => false, { ...enforceOn, fullEvery: 1 });
    const third = await runGate(periodic.opts);
    assert.deepEqual(periodic.ran, full);
    assert.match(third.enforcement?.reason ?? "", /periodic full run/);
    assert.equal(third.enforcement?.skipped.length, 0);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("enforce mode applies only where the repository's enforce policy allows it", async () => {
  const repo = fixture();
  try {
    const full = ["npm run lint", "node scripts/docs.mjs", "npm test"];
    // The kill switch is off.
    const off = options(repo, () => false, { ...enforceOn, env: {}, fullEvery: 0 });
    const killed = await runGate(off.opts);
    assert.deepEqual(off.ran, full);
    assert.equal(killed.enforcement?.kind, "not-opted-in");
    assert.equal(killed.enforcement?.fired_fallback, "kill-switch");

    // The policy refuses (not approved, an open miss, an untrusted range...): the decision is written into the plan.
    const refused = options(repo, () => false, {
      ...enforceOn, fullEvery: 0,
      decideEnforcement: () => ({ policy: "enforce" as const, policy_version: 1 as const, fired_fallback: "policy-not-approved" as const, detail: "no enforce block" }),
    });
    const plan = await planGate(refused.opts);
    assert.deepEqual(plan.enforcement, { allowed: false, fired_fallback: "policy-not-approved", detail: "no enforce block" });
    const gated = options(repo, () => false, { ...enforceOn, fullEvery: 0, plan: JSON.parse(JSON.stringify(plan)), expectHead: repo.head });
    const report = await runGate(gated.opts);
    assert.deepEqual(gated.ran, full);
    assert.equal(report.enforcement?.kind, "not-opted-in");
    assert.match(report.enforcement?.reason ?? "", /policy-not-approved: no enforce block/);

    // A plan made without --mode enforce carries no decision and is never enforced.
    const observed = await planGate(options(repo, () => false).opts);
    assert.equal(observed.enforcement, undefined);
    const unapproved = options(repo, () => false, { ...enforceOn, fullEvery: 0, plan: JSON.parse(JSON.stringify(observed)), expectHead: repo.head });
    const third = await runGate(unapproved.opts);
    assert.deepEqual(unapproved.ran, full);
    assert.match(third.enforcement?.reason ?? "", /no enforcement decision/);

    // An allowed plan made elsewhere is enforced.
    const allowed = await planGate(options(repo, () => false, enforceOn).opts);
    assert.equal(allowed.enforcement?.allowed, true);
    const enforced = options(repo, () => false, { ...enforceOn, fullEvery: 0, plan: JSON.parse(JSON.stringify(allowed)), expectHead: repo.head });
    const fourth = await runGate(enforced.opts);
    assert.deepEqual(enforced.ran, ["npx --no-install eslint src/a.ts", "node --test src/a.test.js"]);
    assert.equal(fourth.enforcement?.kind, "applied");
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("the periodic full run reports the misses the plan would have made", async () => {
  const repo = fixture();
  try {
    const { opts } = options(repo, (command) => command === "node scripts/docs.mjs", { ...enforceOn, fullEvery: 1 });
    const report = await runGate(opts);
    assert.equal(report.enforcement?.kind, "periodic");
    assert.deepEqual(report.enforcement?.misses, ["check[2]"]);
    assert.deepEqual(report.summary.misses, ["check[2]"]);
    assert.equal(gateExitCode(report), 1);
    assert.match(formatGateSummary(report), /MISSES: check\[2\]/);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("the periodic full run is decided by the commit id, so every stage agrees", () => {
  assert.equal(periodicFullRun("0000000a" + "0".repeat(32), 10), true);
  assert.equal(periodicFullRun("00000001" + "0".repeat(32), 10), false);
  assert.equal(periodicFullRun("00000001" + "0".repeat(32), 0), false);
  assert.equal(periodicFullRun(undefined, 10), false);
});

test("a plan made where git history exists drives a gate that runs without it", async () => {
  const repo = fixture();
  try {
    const planning = options(repo, () => false);
    const plan = await planGate(planning.opts);
    assert.equal(planning.ran.length, 0, "planning runs nothing");
    assert.equal(plan.range?.head_sha, repo.head);
    assert.deepEqual(plan.checks.map((c) => [c.id, c.decision]), [["lint", "NARROWED"], ["check[2]", "SKIP"]]);

    // The gating stage gets no analysis at all: only the plan.
    const noAnalysis = async () => { throw new Error("must not analyse when a plan is supplied"); };
    const gating = options(repo, () => false, { only: "checks", plan: JSON.parse(JSON.stringify(plan)), expectHead: repo.head, analyse: noAnalysis });
    const report = await runGate(gating.opts);
    assert.equal(report.plan, "supplied");
    assert.deepEqual(report.checks.map((c) => c.decision), ["NARROWED", "SKIP"]);
    assert.equal(report.summary.diffci_ms, 4000, "analysis time belongs to the planning step");

    for (const [bad, why] of [[null, /missing/], [{ ...plan, schema: "x" }, /missing/], [plan, /not 0{40}/]] as const) {
      const unusable = options(repo, () => false, { only: "checks", plan: bad, expectHead: why.source.includes("0{40}") ? "0".repeat(40) : repo.head, analyse: noAnalysis });
      const result = await runGate(unusable.opts);
      assert.equal(result.plan, "unusable");
      assert.equal(result.analysis.status, "PLAN_UNUSABLE");
      assert.match(result.analysis.reason ?? "", why);
      assert.deepEqual(unusable.ran, ["npm run lint", "node scripts/docs.mjs"], "the full gate still runs");
    }
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("a selective dependency risk is persisted and keeps every gate leaf whole", async () => {
  const repo = fixture();
  try {
    const { opts } = options(repo, () => false, {
      analyse: async () => ({
        status: "OBSERVED",
        commitRange: { baseSha: repo.base, headSha: repo.head, source: "explicit" },
        timings: { totalMs: 500 },
        result: {
          mode: "SELECTIVE", selectedTests: ["src/a.test.js"], totalTestCount: 4, fallbackReasons: [],
          proposedCommands: ["node --test src/a.test.js"],
          riskSignals: [{ level: "info", reason: "DEPENDENCY_MANIFEST" }],
        },
      }) as unknown as ObservationReport,
    });
    const plan = await planGate(opts);
    assert.deepEqual(plan.analysis.global_risk_signals, ["DEPENDENCY_MANIFEST"]);
    assert.ok(plan.checks.length > 0);
    assert.ok(plan.checks.every((check) => check.decision === "RUN"));
    assert.equal(plan.tests.selection, "selected", "the risk makes checks whole without discarding the valid test selection");
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

/** The subset of JSON Schema the published plan schema uses: type, const, enum, required, properties, items, minimum. */
function schemaErrors(schema: any, value: unknown, path = "$"): string[] {
  const errors: string[] = [];
  if ("const" in schema && value !== schema.const) errors.push(`${path}: expected ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: ${JSON.stringify(value)} is not one of ${schema.enum.join(", ")}`);
  const type = Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  if (schema.type && !(schema.type === type || (schema.type === "number" && type === "integer"))) errors.push(`${path}: expected ${schema.type}, got ${type}`);
  if (typeof schema.minimum === "number" && typeof value === "number" && value < schema.minimum) errors.push(`${path}: below ${schema.minimum}`);
  if (type === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!(key in record)) errors.push(`${path}.${key}: required`);
    for (const [key, sub] of Object.entries(schema.properties ?? {})) if (key in record) errors.push(...schemaErrors(sub, record[key], `${path}.${key}`));
  }
  if (type === "array" && schema.items) (value as unknown[]).forEach((item, i) => errors.push(...schemaErrors(schema.items, item, `${path}[${i}]`)));
  return errors;
}

test("plans match the published diffci.gate-plan.v1 schema", async () => {
  const schema = JSON.parse(readFileSync(new URL("../../../../docs/schemas/diffci.gate-plan.v1.schema.json", import.meta.url), "utf8"));
  const repo = fixture();
  try {
    const selective = await planGate(options(repo, () => false).opts);
    const failed = await planGate(options(repo, () => false, { analyse: async () => { throw new Error("boom"); } }).opts);
    assert.equal(failed.tests.selection, "unavailable");
    for (const plan of [selective, failed]) assert.deepEqual(schemaErrors(schema, JSON.parse(JSON.stringify(plan))), []);
    assert.notDeepEqual(schemaErrors(schema, { ...selective, checks: [{ ...selective.checks[0], decision: "MAYBE" }] }), [], "the validator rejects an unknown decision");
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

/** The gate fixture plus a Dockerfile, a Worker the graph models and one it does not; the last commit changes docs only. */
function deployFixture() {
  const repo = fixture();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo.dir, encoding: "utf8" }).trim();
  writeFileSync(join(repo.dir, "Dockerfile"), "FROM node:24-alpine\nCOPY package.json ./\nCOPY src/ ./src/\n");
  for (const worker of ["api", "odd"]) mkdirSync(join(repo.dir, "workers", worker, "src"), { recursive: true });
  writeFileSync(join(repo.dir, "workers/api/wrangler.toml"), 'name = "api"\nmain = "src/index.ts"\n');
  writeFileSync(join(repo.dir, "workers/api/src/index.ts"), "export default {};\n");
  writeFileSync(join(repo.dir, "workers/odd/wrangler.toml"), 'name = "odd"\nmain = "dist/index.js"\n[build]\ncommand = "make"\n');
  git("add", "-A");
  git("commit", "-qm", "targets");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "docs", "guide.md"), "changed\n");
  git("commit", "-qam", "docs");
  return { ...repo, base, head: git("rev-parse", "HEAD") };
}

const workerGraph = { graph: { nodes: [{ path: "workers/api/src/index.ts" }, { path: "src/a.ts" }], transitiveDependenciesOf: () => [] }, unresolved: [] };

function deployOptions(repo: ReturnType<typeof deployFixture>, extra: Partial<GateOptions> = {}) {
  return options(repo, () => false, {
    analyse: async (observeOptions) => {
      observeOptions.onGraph?.(workerGraph as never);
      return {
        status: "OBSERVED", commitRange: { baseSha: repo.base, headSha: repo.head, source: "explicit" }, timings: { totalMs: 5 },
        result: { mode: "SELECTIVE", selectedTests: [], totalTestCount: 4, fallbackReasons: [], proposedCommands: [] },
      } as unknown as ObservationReport;
    },
    ...extra,
  }).opts;
}

test("the change plan adds build and deploy decisions within v1 (#346, #347)", async () => {
  const schema = JSON.parse(readFileSync(new URL("../../../../docs/schemas/diffci.gate-plan.v1.schema.json", import.meta.url), "utf8"));
  const plain = fixture();
  const repo = deployFixture();
  try {
    // A repository without build or deploy targets gets exactly the plan it got before.
    const before = await planGate(options(plain, () => false).opts);
    assert.equal("build" in before, false);
    assert.equal("deploy" in before, false);

    const plan = await planGate(deployOptions(repo));
    assert.deepEqual(plan.build?.map((build) => [build.target, build.decision]), [
      ["Dockerfile", "reuse"], ["workers/api/wrangler.toml", "reuse"], ["workers/odd/wrangler.toml", "build"],
    ]);
    assert.equal(plan.deploy?.environment, "production");
    assert.deepEqual(plan.deploy?.targets.map((target) => [target.id, target.decision]), [
      ["Dockerfile", "reuse"], ["workers/api/wrangler.toml", "reuse"], ["workers/odd/wrangler.toml", "deploy"],
    ], "production is never skipped, and a target DiffCI does not model deploys");
    for (const build of plan.build!) {
      assert.equal(build.key, plan.deploy!.targets.find((target) => target.id === build.target)!.build_key, "one key per artifact");
    }
    assert.match(plan.build![2]!.reason, /a custom `build` command/);
    assert.deepEqual(schemaErrors(schema, JSON.parse(JSON.stringify(plan))), []);
    assert.notDeepEqual(schemaErrors(schema, { ...plan, build: [{ ...plan.build![0], decision: "skip" }] }), [], "a build is never skipped");

    const preview = await planGate(deployOptions(repo, { deployEnvironment: "preview" }));
    assert.deepEqual(preview.deploy?.targets.map((target) => target.decision), ["skip", "skip", "deploy"]);
    assert.deepEqual(preview.build?.map((build) => build.decision), ["reuse", "reuse", "build"]);

    // No analysis: every build builds and every deploy target the graph models deploys.
    const failed = await planGate(options(repo, () => false, { analyse: async () => { throw new Error("boom"); } }).opts);
    assert.ok(failed.build?.every((build) => build.decision === "build"));
    assert.ok(failed.deploy?.targets.every((target) => target.decision === "deploy"));
    assert.match(failed.build![0]!.reason, /could not be analysed \(boom\)/);
  } finally {
    rmSync(plain.dir, { recursive: true, force: true });
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a failed analysis still runs and reports the full gate", async () => {
  const repo = fixture();
  try {
    const { opts, ran } = options(repo, () => false, { analyse: async () => { throw new Error("boom"); } });
    const report = await runGate(opts);
    assert.deepEqual(ran, ["npm run lint", "node scripts/docs.mjs", "npm test"]);
    assert.equal(report.analysis.status, "ERROR");
    assert.ok(report.checks.every((c) => c.decision === "UNPLANNED"));
    assert.equal(report.tests?.selection, "unavailable");
    assert.equal(report.summary.saved_ms, 0);
    assert.equal(gateExitCode(report), 0);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("steps that would start after the time limit is used up are not run", async () => {
  const repo = fixture();
  try {
    const ran: string[] = [];
    const { opts } = options(repo, () => false, {
      timeoutMs: 200,
      run: (command, { timeoutMs }) => {
        ran.push(command);
        // The first step uses the whole limit, as a hung lint would.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timeoutMs + 50);
        return { ...measurement(command, 1, timeoutMs), exitCode: null, timedOut: true };
      },
    });
    const report = await runGate(opts);
    assert.deepEqual(ran, ["npm run lint"]);
    assert.equal(report.checks[0]?.full.status, "timed_out");
    assert.equal(report.checks[1]?.full.status, "not_run");
    assert.equal(report.tests?.full.status, "not_run");
    assert.equal(report.gate.status, "failed");
    assert.deepEqual(report.summary.misses, []);
    // The unrun steps did not fail: the summary must not print them as FAIL, and the totals leave them out.
    const summary = formatGateSummary(report).split("\n");
    const check = report.checks[1]!.id;
    assert.ok(summary.some((line) => line.startsWith(`  --   ${check} 0.0s (not run) - DiffCI:`)), summary.join("\n"));
    assert.ok(summary.some((line) => line.startsWith("  --   tests 0.0s (not run) - DiffCI:")), summary.join("\n"));
    assert.ok(summary.some((line) => line.startsWith(`  FAIL ${report.checks[0]!.id} `)), summary.join("\n"));
    assert.equal(report.summary.basis, "estimated");
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a periodic full run turns its misses into enforce.openUnsafeMisses entries for a person to add", async () => {
  const repo = fixture();
  try {
    const env = { ...enforceOn.env, GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "7" };
    const report = await runGate(options(repo, (command) => command.includes("docs.mjs"), { ...enforceOn, env, fullEvery: 1 }).opts);
    assert.equal(report.enforcement?.kind, "periodic");
    assert.deepEqual(report.enforcement?.misses, ["check[2]"]);
    const entries = report.enforcement?.open_unsafe_misses ?? [];
    assert.equal(entries.length, 1);
    assert.deepEqual({ ...entries[0], detectedAt: "" }, { source: "gate-periodic", step: "check[2]", mainSha: repo.head, detectedAt: "", run: "https://github.com/o/r/actions/runs/7" });
    assert.match(formatGateSummary(report), /Add to enforce\.openUnsafeMisses[\s\S]*"step": "check\[2\]"/);
    // A periodic run with no miss records none.
    const clean = await runGate(options(repo, () => false, { ...enforceOn, fullEvery: 1 }).opts);
    assert.equal(clean.enforcement?.open_unsafe_misses, undefined);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

/** The fixture with diffci.config.json committed before the range, then one more source change. */
function policyFixture(enforce: unknown, where: "base" | "head" = "base") {
  const repo = fixture();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo.dir, encoding: "utf8" }).trim();
  const config = JSON.stringify(enforce === undefined ? {} : { enforce });
  if (where === "base") { writeFileSync(join(repo.dir, "diffci.config.json"), config); git("add", "-A"); git("commit", "-qm", "policy"); }
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 3;\n");
  if (where === "head") writeFileSync(join(repo.dir, "diffci.config.json"), config);
  git("add", "-A");
  git("commit", "-qm", "code");
  return { dir: repo.dir, base, head: git("rev-parse", "HEAD") };
}

const APPROVED = { policyVersion: 1, level: 1, approvedBy: "maintainer", approvedAt: "2026-12-01T00:00:00Z" };

/** No decideEnforcement stub: the real policy path (enforce-policy.ts) reads git, the config and the env. */
function realPolicy(repo: { dir: string; base: string; head: string }, extra: Partial<GateOptions> = {}) {
  return options({ ...repo } as ReturnType<typeof fixture>, () => false, {
    mode: "enforce", env: { DIFFCI_ENFORCE: "on" }, fullEvery: 0,
    analyse: async () => ({
      status: "OBSERVED",
      commitRange: { baseSha: repo.base, headSha: repo.head, source: "explicit" },
      payload: {},
      timings: { totalMs: 500 },
      result: {
        mode: "SELECTIVE", selectedTests: ["src/a.test.js"], totalTestCount: 4, fallbackReasons: [], proposedCommands: ["node --test src/a.test.js"],
        graph: { confidence: "COMPLETE" }, riskSignals: [], changedFiles: ["src/a.ts"],
      },
    }) as unknown as ObservationReport,
    ...extra,
  });
}

test("enforce policy, end to end: an approved enforce block at the range base applies the plan, in one stage and across --plan-out/--plan", async () => {
  const repo = policyFixture(APPROVED);
  try {
    const oneStage = realPolicy(repo);
    const report = await runGate(oneStage.opts);
    assert.equal(report.enforcement?.kind, "applied", report.enforcement?.reason);
    assert.deepEqual(oneStage.ran, ["npx --no-install eslint src/a.ts", "node --test src/a.test.js"]);

    const plan = await planGate(realPolicy(repo).opts);
    assert.deepEqual(plan.enforcement, { allowed: true, fired_fallback: null, detail: "every enforce check passed" });
    const second = realPolicy(repo, { plan: JSON.parse(JSON.stringify(plan)), expectHead: repo.head });
    const staged = await runGate(second.opts);
    assert.equal(staged.enforcement?.kind, "applied");
    assert.deepEqual(second.ran, oneStage.ran);
  } finally { rmSync(repo.dir, { recursive: true, force: true }); }
});

test("enforce policy, end to end: no block, a block added by the change itself, or an open miss runs the full gate", async () => {
  const full = ["npm run lint", "node scripts/docs.mjs", "npm test"];
  const cases: Array<[string, ReturnType<typeof policyFixture>, RegExp]> = [
    ["no enforce block", policyFixture(undefined), /policy-not-approved: diffci\.config\.json at the range base has no `enforce` block/],
    ["block only in the change", policyFixture(APPROVED, "head"), /policy-not-approved/],
    ["open unsafe miss", policyFixture({ ...APPROVED, openUnsafeMisses: [{ source: "gate-periodic", step: "lint" }] }), /open-unsafe-miss/],
  ];
  for (const [label, repo, reason] of cases) {
    try {
      for (const staged of [false, true]) {
        const extra = staged ? { plan: JSON.parse(JSON.stringify(await planGate(realPolicy(repo).opts))), expectHead: repo.head } : {};
        const run = realPolicy(repo, extra);
        const report = await runGate(run.opts);
        assert.equal(report.enforcement?.kind, "not-opted-in", `${label}${staged ? " (staged)" : ""}`);
        assert.match(report.enforcement?.reason ?? "", reason, label);
        assert.deepEqual(run.ran, full, label);
      }
    } finally { rmSync(repo.dir, { recursive: true, force: true }); }
  }
});
