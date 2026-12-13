import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  analyseGpuGate,
  collectGpuGate,
  formatGpuGateReport,
  isGpuRunner,
  priceRange,
  runGpuGateCommand,
  watchFile,
  workflowJobs,
  type GpuGateCheck,
  type GpuGateData,
  type GpuGateJob,
  type GpuGateRun,
} from "../../src/client/gpu-gate.js";
import type { GitHubGet } from "../../src/client/red-builds.js";

const REPO = "acme/kernels";
const GPU_YML = [
  "on: pull_request",
  "jobs:",
  "  quick-lint:",
  "    runs-on: ubuntu-latest",
  "    steps: [{ run: ruff check }]",
  "  gpu-tests:",
  "    name: GPU tests (${{ matrix.py }})",
  "    runs-on: [self-hosted, a100]",
  "    strategy: { matrix: { py: ['3.11'] } }",
  "    steps: [{ run: pytest }]",
  "  gpu-bench:",
  "    runs-on: [self-hosted, a100]",
  "    timeout-minutes: 30",
  "    needs: quick-lint",
  "    steps: [{ run: python bench.py }]",
  "",
].join("\n");

const T0 = Date.parse("2026-12-01T10:00:00Z");
const at = (commit: number, minutes: number) => new Date(T0 + commit * 3_600_000 + minutes * 60_000).toISOString();
const sha = (n: number) => String(n).repeat(40).slice(0, 40);
const GPU = ["self-hosted", "a100"];
const CPU = ["ubuntu-latest"];

function job(id: number, name: string, labels: string[], commit: number, start: number, minutes: number, conclusion = "success"): GpuGateJob {
  return { id, name, labels, attempt: 1, startedAt: at(commit, start), completedAt: at(commit, start + minutes), conclusion };
}

function check(id: number, name: string, commit: number, start: number, minutes: number, conclusion = "success"): GpuGateCheck {
  return { id, name, app: "github-actions", startedAt: at(commit, start), completedAt: at(commit, start + minutes), conclusion };
}

/**
 * Six commits, each with one run of the GPU workflow (sampled 6 of 12 runs, so every figure doubles):
 * - commit 1: CI's typecheck fails for good at +4 min; GPU tests (+10, 20 min) and the bench (+10, 45 min) run anyway.
 * - commit 2: CI's lint fails, then passes on a rerun: a flake, nothing failed for good.
 * - commit 3: the GPU workflow's own quick-lint fails at +5; GPU tests start at +6 anyway (a `needs:` fixes it).
 * - commit 6: GPU tests hang for 300 minutes and are cancelled.
 */
function fixture(): GpuGateData {
  const runs: GpuGateRun[] = [];
  const jobs: Record<string, GpuGateJob[]> = {};
  const checks: Record<string, GpuGateCheck[]> = {};
  for (let c = 1; c <= 6; c++) {
    const runId = 100 + c;
    runs.push({ id: runId, workflowId: 2, workflowName: "GPU", workflowPath: ".github/workflows/gpu.yml", headSha: sha(c), createdAt: at(c, 0) });
    const quickLint = job(runId * 10 + 1, "quick-lint", CPU, c, 0, 5, c === 3 ? "failure" : "success");
    const gpuTests = c === 6
      ? job(runId * 10 + 2, "GPU tests (3.11)", GPU, c, 10, 300, "cancelled")
      : job(runId * 10 + 2, "GPU tests (3.11)", GPU, c, c === 3 ? 6 : 10, 20);
    const list = [quickLint, gpuTests];
    if (c === 1) list.push(job(runId * 10 + 3, "gpu-bench", GPU, c, 10, 45));
    jobs[runId] = list;
    const cs: GpuGateCheck[] = list.map((j) => ({ id: j.id, name: j.name, app: "github-actions", startedAt: j.startedAt, completedAt: j.completedAt, conclusion: j.conclusion }));
    cs.push(check(9000 + c, "typecheck", c, 0, 4, c === 1 ? "failure" : "success"));
    if (c === 2) cs.push(check(9100 + c, "lint", c, 0, 3, "failure"), check(9200 + c, "lint", c, 10, 3, "success"));
    else cs.push(check(9100 + c, "lint", c, 0, 3, c === 1 ? "failure" : "success"));
    cs.push(check(9300 + c, "Label PR", c, 0, 1, "failure"));
    checks[sha(c)] = cs;
  }
  return {
    repository: REPO, days: 30, since: "2026-11-11", until: "2026-12-11",
    gpuWorkflows: [{ id: 2, name: "GPU", path: ".github/workflows/gpu.yml", runsInWindow: 12 }],
    runs, jobs, checks, workflowFiles: { ".github/workflows/gpu.yml": GPU_YML }, stoppedEarly: null,
  };
}

describe("gpu-gate runners and workflow files", () => {
  it("recognises GPU runners by label and prices them", () => {
    assert.equal(isGpuRunner(["self-hosted", "a100"]), true);
    assert.equal(isGpuRunner(["linux.g5.4xlarge.nvidia.gpu"]), true);
    assert.equal(isGpuRunner(["ubuntu-latest"]), false);
    assert.equal(isGpuRunner(["runner=windows-cpu", "cuda"]), false, "a CPU runner whose tag names CUDA");
    assert.deepEqual(priceRange(["self-hosted", "a100"]), [3, 5]);
    assert.deepEqual(priceRange(["linux.dgx.b200"]), [40, 114]);
    assert.deepEqual(priceRange(["gpu"]), [0.53, 4.2], "an unknown GPU card gets the widest range");
  });

  it("reads job keys, timeouts and needs, and matches API job names with matrix values", () => {
    const jobs = workflowJobs(GPU_YML);
    const gpu = jobs.find((j) => j.key === "gpu-tests")!;
    assert.equal(gpu.timeoutMinutes, null);
    assert.equal(gpu.matcher.test("GPU tests (3.11)"), true);
    assert.equal(gpu.matcher.test("GPU benchmarks"), false);
    const bench = jobs.find((j) => j.key === "gpu-bench")!;
    assert.equal(bench.timeoutMinutes, 30);
    assert.deepEqual(bench.needs, ["quick-lint"]);
    assert.deepEqual(workflowJobs("not: [valid"), []);
    assert.equal(workflowJobs("jobs:\n  a:\n    timeout-minutes: ${{ inputs.t }}\n")[0]!.timeoutMinutes, "expression");
  });
});

describe("analyseGpuGate", () => {
  const report = analyseGpuGate(fixture());

  it("totals GPU-job time scaled from the sample to the window", () => {
    assert.equal(report.read.runsSampled, 6);
    assert.equal(report.read.runsInWindow, 12);
    assert.equal(report.read.commits, 6);
    assert.equal(report.gpuHours, 14.8, "(5 x 20 + 300 + 45) min x 2");
    assert.deepEqual(report.usd, [45, 74], "A100 at $3-5 an hour");
  });

  it("suggests a timeout from runs that did not hang, and counts what it would have cut", () => {
    assert.equal(report.hung.hours, 10, "300 min x 2");
    const tests = report.hung.rows.find((r) => r.job === "gpu-tests")!;
    assert.equal(tests.timeoutNow, null);
    assert.equal(tests.hungJobs, 1);
    assert.equal(tests.suggestedMinutes, 60, "3 x the 20-minute median beats the p99 of 20 + 15");
    assert.equal(tests.savedHours, 8, "(300 - 60) min x 2");
    assert.equal(tests.wronglyCut, 0);
    assert.equal(tests.overLimit, 0);
  });

  it("counts a GPU job no runner picked up as queue time, not as a hung GPU job", () => {
    // LlamaFactory's self-hosted GPU runner took no job from April 2026: every job sat queued 24 h, runner_id 0 (2026-12-13).
    const data = fixture();
    const job = data.jobs[106]![1]!;
    job.runnerId = 0;
    const report = analyseGpuGate(data);
    assert.equal(report.neverRan.jobs, 2, "one sampled job, scaled x2");
    assert.equal(report.neverRan.queuedHours, 10);
    assert.equal(report.hung.hours, 0);
    assert.match(formatGpuGateReport(report), /2 GPU jobs never got a runner: they waited 10 h in the queue/);
  });

  it("asks for an explicit limit when a job with none ran past 6 hours", () => {
    // LlamaFactory's self-hosted GPU tests ran up to 24 h with no timeout-minutes (2026-12-13).
    const data = fixture();
    data.jobs[106]![1]!.completedAt = at(6, 10 + 1440);
    const row = analyseGpuGate(data).hung.rows.find((r) => r.job === "gpu-tests")!;
    assert.equal(row.overLimit, 1);
    assert.match(row.note, /nothing stopped it on this runner, so set the limit explicitly/);
  });

  it("flags a job that ran well past its own limit", () => {
    const bench = report.hung.rows.find((r) => r.job === "gpu-bench")!;
    assert.equal(bench.timeoutNow, 30);
    assert.equal(bench.overLimit, 1);
    assert.match(bench.note, /runner needs its own watchdog/);
  });

  it("splits fail-fast time into a needs: fix and other workflows", () => {
    const ff = report.failFast;
    assert.equal(ff.hours, 2.8, "commit 1: 20 + 45 min, commit 3: 20 min, all x 2");
    assert.equal(ff.sameWorkflowHours, 0.7);
    assert.equal(ff.otherWorkflowHours, 2.2);
    assert.deepEqual(ff.needs, [{ kind: "needs", workflow: ".github/workflows/gpu.yml", gpuJob: "gpu-tests", cpuJob: "quick-lint", hours: 0.7, commits: 1 }]);
  });

  it("watches a check from another workflow that fails for real and early, and skips flaky and non-signal checks", () => {
    const ff = report.failFast;
    assert.deepEqual(ff.watch.map((w) => [w.name, w.mode]), [["typecheck", "hold"]]);
    assert.ok(!ff.watch.some((w) => w.name === "lint"), "lint passed on a rerun after one of its two failures");
    assert.ok(!ff.watch.some((w) => w.name === "Label PR"), "a labeler is not a red signal");
    assert.equal(ff.watchSavedHours, 2.2, "commit 1's GPU tests and bench, x 2");
    assert.equal(ff.stoppedJobs, 2);
    assert.equal(ff.wrongStops, 0);
    assert.ok(!ff.watch.some((w) => w.name === "quick-lint"), "the GPU workflow's own job gets a needs: hint, not a watch");
    assert.deepEqual(ff.missed, { rare: 0, flaky: 1, late: 0 }, "commit 1 first failed on lint (+3 min), which is flaky on commit 2");
  });

  it("formats a report that says it changes nothing", () => {
    const text = formatGpuGateReport(report);
    assert.match(text, /Add `timeout-minutes: 60`/);
    assert.match(text, /give gpu-tests `needs: \[quick-lint\]`/);
    assert.match(text, /- typecheck: on 100% of GPU commits/);
    assert.match(text, /This report changes nothing/);
    assert.deepEqual(watchFile(report).hold, ["typecheck"]);
  });

  it("suggests lowering a limit that let a job hang", () => {
    const data = fixture();
    data.workflowFiles[".github/workflows/gpu.yml"] = GPU_YML.replace("    strategy:", "    timeout-minutes: 320\n    strategy:");
    const row = analyseGpuGate(data).hung.rows.find((r) => r.job === "gpu-tests")!;
    assert.equal(row.timeoutNow, 320);
    assert.equal(row.suggestedMinutes, 60);
    assert.match(formatGpuGateReport(analyseGpuGate(data)), /Lower `timeout-minutes` from 320 to 60/);
  });

  it("points a failed CPU leg of the GPU job's own matrix to fail-fast, not to needs: on itself", () => {
    // palace's build-containers matrix has CPU and GPU legs (2026-12-13).
    const data = fixture();
    for (const j of data.jobs[103]!) if (j.name === "quick-lint") j.name = "GPU tests (cpu)";
    for (const c of data.checks[sha(3)]!) if (c.name === "quick-lint") c.name = "GPU tests (cpu)";
    const report = analyseGpuGate(data);
    assert.deepEqual(report.failFast.needs.map((n) => [n.kind, n.gpuJob, n.cpuJob]), [["matrix", "gpu-tests", "gpu-tests"]]);
    assert.match(formatGpuGateReport(report), /a CPU leg of gpu-tests's own matrix failed first; `strategy.fail-fast`/);
  });

  it("says so when no workflow runs on a GPU", () => {
    const empty = analyseGpuGate({ ...fixture(), gpuWorkflows: [] });
    assert.equal(empty.gpuHours, 0);
    assert.match(formatGpuGateReport(empty), /No workflow in the window ran a job on a GPU runner/);
  });
});

/** A fake GitHub API: two workflows, one with a GPU job. */
function fakeGitHub(): { get: GitHubGet; calls: string[] } {
  const calls: string[] = [];
  const data = fixture();
  const ciRuns = [1, 2, 3].map((c) => ({ id: 200 + c, workflow_id: 1, name: "CI", path: ".github/workflows/ci.yml", head_sha: sha(c), created_at: at(c, 0) }));
  // The newest GPU run is a fork PR waiting for approval: no jobs. The probe must look past it (LlamaFactory).
  const waiting = { id: 999, workflow_id: 2, name: "GPU", path: ".github/workflows/gpu.yml", head_sha: sha(7), created_at: at(7, 0), conclusion: "action_required" };
  const gpuRuns = [waiting, ...data.runs.map((r) => ({ id: r.id, workflow_id: 2, name: "GPU", path: ".github/workflows/gpu.yml", head_sha: r.headSha, created_at: r.createdAt, conclusion: "success" }))];
  const get: GitHubGet = async (path) => {
    calls.push(path);
    if (path.startsWith(`repos/${REPO}/actions/runs?`)) return { status: 200, body: { workflow_runs: [...gpuRuns, ...ciRuns] } };
    if (path.startsWith(`repos/${REPO}/actions/workflows/2/runs?`)) return { status: 200, body: { total_count: 12 } };
    const jobsMatch = path.match(/actions\/runs\/(\d+)\/jobs/);
    if (jobsMatch) {
      const id = Number(jobsMatch[1]);
      if (id === 999) return { status: 200, body: { jobs: [] } };
      const list = data.jobs[id] ?? [{ id: id * 10, name: "test", labels: CPU, attempt: 1, startedAt: at(1, 0), completedAt: at(1, 4), conclusion: "success" }];
      return { status: 200, body: { jobs: list.map((j) => ({ id: j.id, name: j.name, labels: j.labels, run_attempt: 1, started_at: j.startedAt, completed_at: j.completedAt, conclusion: j.conclusion })) } };
    }
    const checksMatch = path.match(/commits\/([0-9a-f]+)\/check-runs/);
    if (checksMatch) {
      const list = data.checks[checksMatch[1]!] ?? [];
      return { status: 200, body: { check_runs: list.map((c) => ({ id: c.id, name: c.name, app: { slug: "github-actions" }, started_at: c.startedAt, completed_at: c.completedAt, conclusion: c.conclusion })) } };
    }
    if (path === `repos/${REPO}/contents/.github/workflows/gpu.yml`) return { status: 200, body: { content: Buffer.from(GPU_YML).toString("base64") } };
    return { status: 404, body: undefined };
  };
  return { get, calls };
}

describe("collectGpuGate", () => {
  it("finds the GPU workflow, samples its runs and reads their commits' checks", async () => {
    const { get, calls } = fakeGitHub();
    const data = await collectGpuGate({ repository: REPO, get, now: new Date("2026-12-11T00:00:00Z") });
    assert.deepEqual(data.gpuWorkflows.map((w) => [w.path, w.runsInWindow]), [[".github/workflows/gpu.yml", 12]], "a run waiting for approval does not hide the GPU workflow");
    assert.equal(data.since, "2026-11-11");
    assert.equal(Object.keys(data.checks).length, 6);
    assert.ok(data.workflowFiles[".github/workflows/gpu.yml"]?.includes("gpu-tests"));
    assert.ok(calls.every((path) => !/\b(cancel|rerun|dispatches)\b/.test(path)), "read-only calls only");
    const report = analyseGpuGate(data);
    assert.equal(report.read.runsSampled, 7, "the waiting run is in the sample, with no GPU time");
    assert.equal(report.gpuHours, 12.7, "445 min x 12/7");
    assert.deepEqual(report.failFast.watch.map((w) => w.name), ["typecheck"]);
  });
});

describe("runGpuGateCommand", () => {
  it("refuses anything but suggest, and bad arguments", async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: string) => errors.push(String(line));
    try {
      assert.equal(await runGpuGateCommand(["hold", REPO]), 2);
      assert.match(errors.join("\n"), /DiffCI does not hold or cancel GPU jobs/);
      assert.equal(await runGpuGateCommand(["suggest", "not-a-repo"], {}, { get: fakeGitHub().get }), 2);
      assert.equal(await runGpuGateCommand(["suggest", REPO, "--days", "400"]), 2);
      assert.equal(await runGpuGateCommand(["suggest", REPO, "--cancel"]), 2);
    } finally {
      console.error = original;
    }
  });

  it("writes the report, the watch list and the data it read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "diffci-gpu-gate-"));
    const logs: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = (line: string) => logs.push(String(line));
    console.error = () => undefined;
    try {
      const args = ["suggest", REPO, "--json", join(dir, "report.json"), "--out", join(dir, "watch.json"), "--data", join(dir, "data.json")];
      assert.equal(await runGpuGateCommand(args, {}, { get: fakeGitHub().get, now: new Date("2026-12-11T00:00:00Z") }), 0);
      assert.match(logs.join("\n"), /GPU CI report for acme\/kernels/);
      assert.equal(JSON.parse(readFileSync(join(dir, "report.json"), "utf8")).gpuHours, 12.7);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, "watch.json"), "utf8")).hold, ["typecheck"]);
      logs.length = 0;
      assert.equal(await runGpuGateCommand(["suggest", "--from", join(dir, "data.json")]), 0, "recomputes from saved data without a token");
      assert.match(logs.join("\n"), /Add `timeout-minutes: 60`/);
      writeFileSync(join(dir, "bad.json"), "{");
      assert.equal(await runGpuGateCommand(["suggest", "--from", join(dir, "bad.json")]), 2);
    } finally {
      console.log = log;
      console.error = error;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
