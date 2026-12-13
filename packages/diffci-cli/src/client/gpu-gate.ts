/**
 * `diffci gpu-gate suggest <owner/repo>`: a read-only report of where a repository's GPU CI time goes on pull
 * requests, and the workflow changes that would cut the waste. It reads GitHub Actions history and runs, stops
 * and changes nothing (GPU fail-fast 01, part C).
 *
 * It reports two kinds of waste, with the rules of DiffCI's GPU studies (11b and 11c, 2026-12-13):
 * - Hung GPU jobs: cancelled or timed out after at least 60 minutes and more than 3x the job's median (or 6 h).
 *   For each GPU job with no `timeout-minutes`, it suggests the larger of 3x the median and the p99 (of runs that
 *   did not hang) plus 15 minutes, and counts the jobs that finished normally yet ran past it (those would have been cut wrongly).
 * - GPU time after a CPU check had already failed for good on the same commit (no rerun of that check passed).
 *   When the check is a job of the same workflow run, a `needs:` line fixes it, with no DiffCI. Across
 *   workflows GitHub has no fix, so it lists the checks worth watching: present on at least 30% of GPU
 *   commits, flaky in at most 2% of their failures, and usually finished before the GPU jobs end. It then
 *   shows what stopping on them would have saved on this history, and how many stops would have been wrong.
 *
 * Every figure comes from a sample of the window's runs, scaled to all of them; dollar ranges use modelled list
 * prices by runner label. Pacing follows DiffCI's outreach rules through red-builds' client.
 */
import { writeFileSync } from "node:fs";
import { parse } from "yaml";

import { githubClient, resolveGitHubToken, StopCollection, type GitHubGet } from "./red-builds.js";

export const GPU_GATE_SCHEMA = 1;

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

/** Runner labels that name a GPU (the study 11 rule). */
export const GPU_RUNNER = /(gpu|nvidia|cuda|g4dn|\bg5|\bg6|a10g?\b|a100|h100|h200|\bl4\b|l40|\bt4\b|b200|mi2\d\d|mi3\d\d|rocm|amd-?gpu|tpu)/i;
/** A CPU runner whose tag names CUDA (xgboost's `runner=windows-cpu ... cuda`) is not a GPU runner. */
const CPU_TAG = /runner=[\w-]*cpu\b/i;
/** Check names that are not a red signal for the change: bots, reports, docs, benchmarks, labels. */
export const NOT_A_RED_SIGNAL = /bot|summary|report|title|documentation|\bdocs?\b|benchmark|fuzzer|^gate$|evaluate|label/i;

/** $ per GPU-job hour (low, high) by runner label; the first match wins. Sources: study 11b, Pricing. */
const PRICES: Array<[RegExp, [number, number]]> = [
  [/dgx\.b200|b200/, [40, 114]],
  [/a10g-8/, [16, 16.3]],
  [/a100-4gpu/, [12, 16]],
  [/gpu-2$/, [2, 8]],
  [/h100|h200/, [2.5, 12.3]],
  [/mi3\d\d|gfx9[45]0/, [2, 6]],
  [/a100/, [3, 5]],
  [/tpu/, [1.2, 8]],
  [/a10g?\b|a10g|\bl4\b|=l4|l40/, [1, 2]],
  [/t4|g4dn/, [0.53, 1.2]],
  [/rocm|mi2\d\d|amd/, [1.5, 4]],
  [/./, [0.53, 4.2]],
];

const HUNG_MIN = 60;
const HUNG_FACTOR = 3;
const RUNAWAY_MIN = 360;
const DEFAULT_TIMEOUT = 360;
const WATCH_SEEN = 0.3;
const WATCH_FLAKY = 0.02;
const HOLD_SLACK_MIN = 10;
const POLL_LAG_MIN = 0.5;
const MIN_RUNS_FOR_LIMIT = 5;

export function isGpuRunner(labels: readonly string[] | null | undefined): boolean {
  const text = (labels ?? []).join(" ");
  return GPU_RUNNER.test(text) && !CPU_TAG.test(text);
}

export function priceRange(labels: readonly string[]): [number, number] {
  const text = labels.join(" ").toLowerCase();
  return PRICES.find(([pattern]) => pattern.test(text))![1];
}

export interface GpuGateRun {
  id: number;
  workflowId: number;
  workflowName: string;
  workflowPath: string;
  headSha: string;
  createdAt: string;
}

export interface GpuGateJob {
  id: number;
  name: string;
  labels: string[];
  attempt: number;
  /** 0 when no runner ever picked the job up: it waited in the queue until GitHub cancelled it. Absent in older data. */
  runnerId?: number | null;
  startedAt: string | null;
  completedAt: string | null;
  conclusion: string | null;
}

export interface GpuGateCheck {
  id: number;
  name: string;
  app: string | null;
  startedAt: string | null;
  completedAt: string | null;
  conclusion: string | null;
}

/** What `collectGpuGate` read: plain JSON, so a report can be recomputed from a saved copy. */
export interface GpuGateData {
  repository: string;
  days: number;
  since: string;
  until: string;
  /** GitHub Actions workflows with a GPU job in the window's sample. */
  gpuWorkflows: Array<{ id: number; name: string; path: string; runsInWindow: number }>;
  runs: GpuGateRun[];
  /** Jobs of every attempt, by run id. */
  jobs: Record<string, GpuGateJob[]>;
  /** Check runs on each GPU commit, by head SHA. */
  checks: Record<string, GpuGateCheck[]>;
  /** Workflow file text by path, from the default branch. */
  workflowFiles: Record<string, string>;
  stoppedEarly: string | null;
}

const ms = (iso: string | null) => (iso ? Date.parse(iso) : NaN);
const minutesBetween = (from: number, to: number) => (Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, (to - from) / 60_000) : 0);

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function quantile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

/** A job name without its matrix suffix: "GPU tests (a100, 3.11)" -> "GPU tests". */
export function baseJobName(name: string): string {
  return name.replace(/\s*\(.*\)$/, "");
}

export interface WorkflowJob {
  key: string;
  timeoutMinutes: number | null | "expression";
  needs: string[];
  /** Matches an API job name (its last " / " segment, matrix suffix allowed). */
  matcher: RegExp;
  literal: number;
}

/** The jobs of a workflow file, with their timeouts and `needs:`. Unparseable YAML gives no jobs. */
export function workflowJobs(text: string): WorkflowJob[] {
  let doc: any;
  try {
    doc = parse(text);
  } catch {
    return [];
  }
  const jobs = doc && typeof doc === "object" ? doc.jobs : undefined;
  if (!jobs || typeof jobs !== "object") return [];
  const out: WorkflowJob[] = [];
  for (const [key, job] of Object.entries<any>(jobs)) {
    if (!job || typeof job !== "object") continue;
    const display = typeof job.name === "string" ? job.name : key;
    const parts = display.split(/\$\{\{[^}]*\}\}/);
    const pattern = parts.map((part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*?");
    const raw = job["timeout-minutes"];
    out.push({
      key,
      timeoutMinutes: raw === undefined ? null : typeof raw === "number" ? raw : "expression",
      needs: Array.isArray(job.needs) ? job.needs.map(String) : typeof job.needs === "string" ? [job.needs] : [],
      matcher: new RegExp(`^${pattern}(\\s*\\(.*\\))?$`, "i"),
      literal: parts.join("").length,
    });
  }
  return out.sort((a, b) => b.literal - a.literal);
}

function findJob(jobs: WorkflowJob[], apiName: string): WorkflowJob | undefined {
  const own = (apiName.split(" / ").at(-1) ?? apiName).trim();
  return jobs.find((job) => job.matcher.test(own));
}

export interface LimitRow {
  workflow: string;
  job: string;
  runs: number;
  medianMinutes: number;
  p99Minutes: number;
  longestMinutes: number;
  hungJobs: number;
  hungHours: number;
  /** The job's `timeout-minutes`: a number, null when unset (GitHub's default is 360), or "unknown". */
  timeoutNow: number | null | "unknown";
  suggestedMinutes: number | null;
  /** Hung hours the suggested limit would have cut. */
  savedHours: number;
  /** Jobs that finished normally but ran past the suggested limit: it would have cut them wrongly. */
  wronglyCut: number;
  /** Jobs that ran more than 10 minutes past the limit set now: a runner-side watchdog is needed. */
  overLimit: number;
  note: string;
}

export interface WatchEntry {
  name: string;
  mode: "hold" | "watch";
  seenShare: number;
  failures: number;
  flakyFailures: number;
  medianFinishMinutes: number;
}

export interface NeedsHint {
  /** needs: a CPU job of the same workflow; matrix: a CPU leg of the GPU job's own matrix. */
  kind: "needs" | "matrix";
  workflow: string;
  gpuJob: string;
  cpuJob: string;
  hours: number;
  commits: number;
}

export interface GpuGateReport {
  schema: number;
  repository: string;
  window: { days: number; since: string; until: string };
  read: { gpuWorkflows: string[]; runsSampled: number; runsInWindow: number; commits: number; stoppedEarly: string | null };
  gpuHours: number;
  usd: [number, number];
  /** GPU jobs no runner picked up: queue time, not GPU time. Scaled to the window. */
  neverRan: { jobs: number; queuedHours: number; lastRanAt: string | null };
  hung: { hours: number; share: number; usd: [number, number]; rows: LimitRow[] };
  failFast: {
    hours: number;
    share: number;
    usd: [number, number];
    sameWorkflowHours: number;
    otherWorkflowHours: number;
    needs: NeedsHint[];
    watch: WatchEntry[];
    watchSavedHours: number;
    watchUsd: [number, number];
    stoppedJobs: number;
    wrongStops: number;
    missed: { rare: number; flaky: number; late: number };
  };
}

interface GpuRecord {
  run: GpuGateRun;
  job: GpuGateJob;
  minutes: number;
  start: number;
  end: number;
  scale: number;
  price: [number, number];
  hung: boolean;
}

/** A job's usual time: the median of its runs that passed or failed, or of all its runs when none did. */
function baseline(group: GpuRecord[]): { med: number; finished: number[] } {
  const finished = group.filter((r) => r.job.conclusion === "success" || r.job.conclusion === "failure").map((r) => r.minutes);
  return { med: median(finished.length ? finished : group.map((r) => r.minutes)), finished };
}

const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;
const ceilTo5 = (value: number) => Math.ceil(value / 5) * 5;

/** Pure: the report from what was read. */
export function analyseGpuGate(data: GpuGateData): GpuGateReport {
  const gpuWorkflowIds = new Set(data.gpuWorkflows.map((w) => w.id));
  const runs = data.runs.filter((run) => gpuWorkflowIds.has(run.workflowId) && Array.isArray(data.jobs[run.id]));
  const sampled = new Map<number, number>();
  for (const run of runs) sampled.set(run.workflowId, (sampled.get(run.workflowId) ?? 0) + 1);
  const scaleOf = (workflowId: number) => {
    const total = data.gpuWorkflows.find((w) => w.id === workflowId)?.runsInWindow ?? 0;
    const n = sampled.get(workflowId) ?? 0;
    return n ? Math.max(1, total / n) : 1;
  };

  const labelsById = new Map<number, string[]>();
  for (const jobs of Object.values(data.jobs)) for (const job of jobs) labelsById.set(job.id, job.labels);

  // GPU jobs of the sampled runs, every attempt.
  const records: GpuRecord[] = [];
  const neverRan: Array<{ run: GpuGateRun; job: GpuGateJob; waited: number }> = [];
  for (const run of runs) {
    for (const job of data.jobs[run.id]!) {
      if (!isGpuRunner(job.labels) || job.conclusion === "skipped") continue;
      if (job.runnerId === 0) {
        // Queued for a GPU runner that never took it (LlamaFactory, 2026-12-13): no GPU ran, and the GPU CI is not running.
        neverRan.push({ run, job, waited: minutesBetween(ms(job.startedAt), ms(job.completedAt)) });
        continue;
      }
      const start = ms(job.startedAt);
      const end = ms(job.completedAt);
      const minutes = minutesBetween(start, end);
      if (minutes < 0.2) continue;
      records.push({ run, job, minutes, start, end, scale: scaleOf(run.workflowId), price: priceRange(job.labels), hung: false });
    }
  }
  const gpuIds = new Set(records.map((r) => r.job.id));
  const byName = new Map<string, GpuRecord[]>();
  for (const record of records) {
    const key = `${record.run.workflowPath}\u0000${baseJobName(record.job.name)}`;
    byName.set(key, [...(byName.get(key) ?? []), record]);
  }
  for (const group of byName.values()) {
    const med = baseline(group).med;
    for (const r of group) {
      r.hung = (r.job.conclusion === "cancelled" || r.job.conclusion === "timed_out") && r.minutes >= HUNG_MIN && (r.minutes > HUNG_FACTOR * med || r.minutes >= RUNAWAY_MIN);
    }
  }
  const hours = (r: GpuRecord, minutes = r.minutes) => (minutes * r.scale) / 60;
  const dollars = (r: GpuRecord, minutes = r.minutes): [number, number] => [hours(r, minutes) * r.price[0], hours(r, minutes) * r.price[1]];
  const add = (a: [number, number], b: [number, number]): [number, number] => [a[0] + b[0], a[1] + b[1]];

  let gpuHours = 0;
  let usd: [number, number] = [0, 0];
  for (const r of records) { gpuHours += hours(r); usd = add(usd, dollars(r)); }

  // Hung jobs and limits, per workflow job.
  const files = new Map(Object.entries(data.workflowFiles).map(([path, text]) => [path, workflowJobs(text)]));
  const rows: LimitRow[] = [];
  let hungHours = 0;
  let hungUsd: [number, number] = [0, 0];
  for (const group of byName.values()) {
    const first = group[0]!;
    const minutes = group.map((r) => r.minutes);
    const { med, finished } = baseline(group);
    // The limit comes from runs that finished (passed or failed): a cancelled run says nothing about how long the job needs.
    const p99 = quantile(finished, 0.99);
    const declared = files.has(first.run.workflowPath) ? findJob(files.get(first.run.workflowPath)!, first.job.name) : undefined;
    const timeoutNow: LimitRow["timeoutNow"] = declared === undefined || declared.timeoutMinutes === "expression" ? "unknown" : declared.timeoutMinutes;
    const hung = group.filter((r) => r.hung);
    const groupHungHours = hung.reduce((sum, r) => sum + hours(r), 0);
    hungHours += groupHungHours;
    for (const r of hung) hungUsd = add(hungUsd, dollars(r));
    let suggested: number | null = null;
    let note = "";
    if (finished.length < MIN_RUNS_FOR_LIMIT) note = finished.length ? `only ${finished.length} of its ${group.length} sampled runs finished: too few to suggest a limit` : `none of its ${group.length} sampled runs finished (all cancelled or timed out): too few to suggest a limit`;
    else {
      const candidate = Math.max(15, ceilTo5(Math.max(HUNG_FACTOR * med, p99 + 15)));
      if (timeoutNow === null && candidate < DEFAULT_TIMEOUT) suggested = candidate;
      else if (typeof timeoutNow === "number" && hung.length && candidate < timeoutNow) suggested = candidate;
      else if (timeoutNow === null) note = "its usual run is close to GitHub's 360-minute default; no tighter limit is safe";
      else if (timeoutNow === "unknown") note = "not matched in the workflow file, or its timeout is an expression";
    }
    const limit = typeof timeoutNow === "number" ? timeoutNow : DEFAULT_TIMEOUT;
    const overLimit = group.filter((r) => r.minutes > limit + 10).length;
    const runsText = `${overLimit} run${overLimit === 1 ? "" : "s"}`;
    if (overLimit && typeof timeoutNow === "number") note = `${runsText} went more than 10 minutes past the ${limit}-minute limit: the limit did not stop ${overLimit === 1 ? "it" : "them"}, so the runner needs its own watchdog`;
    else if (overLimit) note = `${runsText} ran past 6 hours: with no timeout-minutes, nothing stopped ${overLimit === 1 ? "it" : "them"} on this runner, so set the limit explicitly`;
    const saved = suggested === null ? 0 : hung.reduce((sum, r) => sum + hours(r, Math.max(0, r.minutes - suggested!)), 0);
    const wronglyCut = suggested === null ? 0 : group.filter((r) => !r.hung && r.minutes > suggested!).length;
    if (!hung.length && suggested === null && !overLimit) continue; // nothing to say about this job
    rows.push({
      workflow: first.run.workflowPath, job: declared?.key ?? baseJobName(first.job.name), runs: group.length,
      medianMinutes: round(med), p99Minutes: round(p99), longestMinutes: round(Math.max(...minutes)),
      hungJobs: hung.length, hungHours: round(groupHungHours), timeoutNow, suggestedMinutes: suggested,
      savedHours: round(saved), wronglyCut, overLimit, note,
    });
  }
  rows.sort((a, b) => b.hungHours - a.hungHours || b.savedHours - a.savedHours);

  // Fail-fast: CPU checks on each GPU commit.
  const recordsBySha = new Map<string, GpuRecord[]>();
  for (const r of records) recordsBySha.set(r.run.headSha, [...(recordsBySha.get(r.run.headSha) ?? []), r]);
  /** `other`: checks from other workflows, by name; the watch list is built from these (a `needs:` covers the GPU workflow's own jobs). */
  interface CommitView { t0: number; byName: Map<string, GpuGateCheck[]>; other: Map<string, GpuGateCheck[]>; final: Map<string, string | null>; trigger?: GpuGateCheck; triggerOwn: boolean }
  const commits = new Map<string, CommitView>();
  for (const sha of recordsBySha.keys()) {
    const all = (data.checks[sha] ?? []).filter((c) => (c.app ?? "github-actions") === "github-actions" && c.startedAt);
    if (!all.length) continue;
    const t0 = Math.min(...all.map((c) => ms(c.startedAt)));
    const cpu = all
      .filter((c) => c.completedAt && !gpuIds.has(c.id) && !NOT_A_RED_SIGNAL.test(c.name))
      .filter((c) => (labelsById.has(c.id) ? !isGpuRunner(labelsById.get(c.id)) : !GPU_RUNNER.test(c.name)))
      .sort((a, b) => ms(a.completedAt) - ms(b.completedAt));
    const own = new Set((recordsBySha.get(sha) ?? []).flatMap((r) => (data.jobs[r.run.id] ?? []).map((j) => j.id)));
    const byName = new Map<string, GpuGateCheck[]>();
    const other = new Map<string, GpuGateCheck[]>();
    const final = new Map<string, string | null>();
    for (const c of cpu) {
      byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
      if (!own.has(c.id)) other.set(c.name, [...(other.get(c.name) ?? []), c]);
      final.set(c.name, c.conclusion);
    }
    const trigger = cpu.find((c) => c.conclusion === "failure" && final.get(c.name) === "failure");
    commits.set(sha, { t0, byName, other, final, trigger, triggerOwn: trigger !== undefined && own.has(trigger.id) });
  }

  // The watch list, from every GPU commit in the window.
  const seen = new Map<string, number>();
  const fails = new Map<string, number>();
  const flaky = new Map<string, number>();
  const finish = new Map<string, number[]>();
  const gpuStart: number[] = [];
  const gpuEnd: number[] = [];
  for (const [sha, view] of commits) {
    for (const r of recordsBySha.get(sha) ?? []) { gpuStart.push(minutesBetween(view.t0, r.start)); gpuEnd.push(minutesBetween(view.t0, r.end)); }
    for (const [name, checks] of view.other) {
      seen.set(name, (seen.get(name) ?? 0) + 1);
      finish.set(name, [...(finish.get(name) ?? []), minutesBetween(view.t0, ms(checks[0]!.completedAt))]);
      if (checks.some((c) => c.conclusion === "failure")) {
        fails.set(name, (fails.get(name) ?? 0) + 1);
        if (view.final.get(name) === "success") flaky.set(name, (flaky.get(name) ?? 0) + 1);
      }
    }
  }
  const nCommits = commits.size;
  const medStart = median(gpuStart);
  const medEnd = median(gpuEnd);
  const watch: WatchEntry[] = [];
  for (const [name, count] of seen) {
    const f = fails.get(name) ?? 0;
    const fl = flaky.get(name) ?? 0;
    const fin = median(finish.get(name)!);
    if (count < WATCH_SEEN * nCommits || fl > WATCH_FLAKY * f || fin >= medEnd || f === 0) continue;
    watch.push({ name, mode: fin <= medStart + HOLD_SLACK_MIN ? "hold" : "watch", seenShare: round(count / nCommits, 2), failures: f, flakyFailures: fl, medianFinishMinutes: round(fin) });
  }
  watch.sort((a, b) => b.failures - a.failures || a.medianFinishMinutes - b.medianFinishMinutes);
  const watched = new Set(watch.map((w) => w.name));

  let ffHours = 0;
  let ffUsd: [number, number] = [0, 0];
  let sameHours = 0;
  let watchHours = 0;
  let watchUsd: [number, number] = [0, 0];
  let stoppedJobs = 0;
  let wrongStops = 0;
  const missed = { rare: 0, flaky: 0, late: 0 };
  const needs = new Map<string, NeedsHint>();
  for (const [sha, view] of commits) {
    const group = (recordsBySha.get(sha) ?? []).filter((r) => !r.hung);
    const trigger = view.trigger;
    if (trigger && !view.triggerOwn && !watched.has(trigger.name)) {
      const f = fails.get(trigger.name) ?? 0;
      if ((seen.get(trigger.name) ?? 0) < WATCH_SEEN * nCommits) missed.rare++;
      else if ((flaky.get(trigger.name) ?? 0) > WATCH_FLAKY * f) missed.flaky++;
      else missed.late++;
    }
    const firstWatched = [...view.other.values()].flat().filter((c) => watched.has(c.name) && c.conclusion === "failure").sort((a, b) => ms(a.completedAt) - ms(b.completedAt))[0];
    const counted = new Set<string>();
    for (const r of group) {
      if (trigger) {
        const to = ms(trigger.completedAt);
        const wasted = r.start >= to ? r.minutes : minutesBetween(to, r.end);
        if (wasted > 0) {
          ffHours += hours(r, wasted);
          ffUsd = add(ffUsd, dollars(r, wasted));
          const sameRun = (data.jobs[r.run.id] ?? []).some((j) => j.id === trigger.id);
          if (sameRun) {
            sameHours += hours(r, wasted);
            const files = data.workflowFiles[r.run.workflowPath] ? workflowJobs(data.workflowFiles[r.run.workflowPath]!) : [];
            const gpuJob = findJob(files, r.job.name)?.key ?? baseJobName(r.job.name);
            const cpuJob = findJob(files, trigger.name)?.key ?? baseJobName(trigger.name.split(" / ").at(-1) ?? trigger.name);
            const key = `${r.run.workflowPath}\u0000${gpuJob}\u0000${cpuJob}`;
            const hint = needs.get(key) ?? { kind: gpuJob === cpuJob ? "matrix" as const : "needs" as const, workflow: r.run.workflowPath, gpuJob, cpuJob, hours: 0, commits: 0 };
            hint.hours += hours(r, wasted);
            if (!counted.has(key)) { hint.commits++; counted.add(key); }
            needs.set(key, hint);
          }
        }
      }
      if (firstWatched) {
        const tc = ms(firstWatched.completedAt) + POLL_LAG_MIN * 60_000;
        const stopped = r.start >= tc ? r.minutes : minutesBetween(tc, r.end);
        if (stopped > 0) {
          stoppedJobs++;
          if (view.final.get(firstWatched.name) === "success") wrongStops++;
          else { watchHours += hours(r, stopped); watchUsd = add(watchUsd, dollars(r, stopped)); }
        }
      }
    }
  }

  const share = (part: number) => (gpuHours ? round(part / gpuHours, 3) : 0);
  const roundUsd = (pair: [number, number]): [number, number] => [Math.round(pair[0]), Math.round(pair[1])];
  return {
    schema: GPU_GATE_SCHEMA,
    repository: data.repository,
    window: { days: data.days, since: data.since, until: data.until },
    read: {
      gpuWorkflows: data.gpuWorkflows.map((w) => w.path),
      runsSampled: runs.length,
      runsInWindow: data.gpuWorkflows.reduce((sum, w) => sum + w.runsInWindow, 0),
      commits: nCommits,
      stoppedEarly: data.stoppedEarly,
    },
    gpuHours: round(gpuHours),
    neverRan: {
      jobs: Math.round(neverRan.reduce((sum, n) => sum + scaleOf(n.run.workflowId), 0)),
      queuedHours: round(neverRan.reduce((sum, n) => sum + (n.waited * scaleOf(n.run.workflowId)) / 60, 0)),
      lastRanAt: records.map((r) => r.job.completedAt ?? "").sort().at(-1) || null,
    },
    usd: roundUsd(usd),
    hung: { hours: round(hungHours), share: share(hungHours), usd: roundUsd(hungUsd), rows },
    failFast: {
      hours: round(ffHours), share: share(ffHours), usd: roundUsd(ffUsd),
      sameWorkflowHours: round(sameHours), otherWorkflowHours: round(ffHours - sameHours),
      needs: [...needs.values()].map((n) => ({ ...n, hours: round(n.hours) })).sort((a, b) => b.hours - a.hours),
      watch, watchSavedHours: round(watchHours), watchUsd: roundUsd(watchUsd), stoppedJobs, wrongStops, missed,
    },
  };
}

/** The watch list as a file: what a future hold/watch job would read. Nothing reads it yet. */
export function watchFile(report: GpuGateReport): Record<string, unknown> {
  return {
    schema: GPU_GATE_SCHEMA,
    repository: report.repository,
    window: report.window,
    note: "Written by `diffci gpu-gate suggest`. Nothing reads this file yet: DiffCI does not hold or cancel GPU jobs.",
    hold: report.failFast.watch.filter((w) => w.mode === "hold").map((w) => w.name),
    watch: report.failFast.watch.map((w) => ({ name: w.name, medianFinishMinutes: w.medianFinishMinutes })),
  };
}

const usdText = ([lo, hi]: [number, number]) => `$${lo.toLocaleString("en-US")}–${hi.toLocaleString("en-US")}`;
const pctText = (value: number) => `${(value * 100).toFixed(1)}%`;
const hoursText = (value: number) => `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })} h`;

export function formatGpuGateReport(report: GpuGateReport): string {
  const lines: string[] = [];
  const { read } = report;
  lines.push(`GPU CI report for ${report.repository}: pull request runs from ${report.window.since} to ${report.window.until}`);
  if (!read.gpuWorkflows.length) {
    lines.push("", "No workflow in the window ran a job on a GPU runner (runner labels naming a GPU, CUDA, ROCm or TPU).");
    if (read.stoppedEarly) lines.push(`Reading stopped early: ${read.stoppedEarly}.`);
    return lines.join("\n");
  }
  lines.push(`Read ${read.runsSampled} of ${read.runsInWindow} runs of ${read.gpuWorkflows.join(", ")}, on ${read.commits} commits. Figures are scaled to all ${read.runsInWindow} runs.`);
  if (read.stoppedEarly) lines.push(`Reading stopped early (${read.stoppedEarly}); the figures cover what was read.`);
  lines.push(`GPU-job time: ${hoursText(report.gpuHours)}, about ${usdText(report.usd)} at modelled list prices for the runner labels.`);
  if (report.neverRan.jobs) {
    lines.push(`${report.neverRan.jobs} GPU job${report.neverRan.jobs === 1 ? "" : "s"} never got a runner: ${report.neverRan.jobs === 1 ? "it" : "they"} waited ${hoursText(report.neverRan.queuedHours)} in the queue until GitHub cancelled ${report.neverRan.jobs === 1 ? "it" : "them"}. ` +
      `That is not GPU time, but the GPU CI is not running: check that the runner is online and its labels match \`runs-on\`.` +
      (report.neverRan.lastRanAt ? ` The last sampled GPU job that ran ended ${report.neverRan.lastRanAt.slice(0, 10)}.` : " No sampled GPU job ran at all."));
  }

  const { hung, failFast } = report;
  lines.push("", `1. Hung GPU jobs: ${hoursText(hung.hours)} (${pctText(hung.share)}), ${usdText(hung.usd)}`);
  if (!hung.rows.length) lines.push("   No hung GPU job, and every GPU job has a limit or too few runs to suggest one.");
  for (const row of hung.rows) {
    const now = row.timeoutNow === null ? "no timeout-minutes (360 by default)" : row.timeoutNow === "unknown" ? "timeout unknown" : `timeout-minutes: ${row.timeoutNow}`;
    lines.push(`   - ${row.workflow} / ${row.job}: ${row.runs} runs, median ${row.medianMinutes} min, p99 ${row.p99Minutes} min, longest ${row.longestMinutes} min; ${now}`);
    if (row.hungJobs) lines.push(`     ${row.hungJobs} hung, ${hoursText(row.hungHours)}`);
    if (row.suggestedMinutes !== null) {
      const verb = typeof row.timeoutNow === "number" ? `Lower \`timeout-minutes\` from ${row.timeoutNow} to ${row.suggestedMinutes}` : `Add \`timeout-minutes: ${row.suggestedMinutes}\``;
      lines.push(`     ${verb} (the larger of 3x the median and the p99 + 15 min of runs that finished): it would have cut ${hoursText(row.savedHours)} of hung time` +
        (row.wronglyCut ? `, and ${row.wronglyCut} run${row.wronglyCut === 1 ? "" : "s"} that finished normally` : ", and no run that finished normally"));
    }
    if (row.note) lines.push(`     ${row.note}`);
  }

  lines.push("", `2. GPU time after a CPU check had already failed for good: ${hoursText(failFast.hours)} (${pctText(failFast.share)}), ${usdText(failFast.usd)}`);
  lines.push("   \"For good\": no rerun of that check passed on the same commit, so the commit could not merge as it was.");
  if (failFast.sameWorkflowHours > 0) {
    lines.push(`   In the same workflow: ${hoursText(failFast.sameWorkflowHours)}. The workflow itself can fix these, with no DiffCI:`);
    for (const hint of failFast.needs) {
      const where = `(${hoursText(hint.hours)} on ${hint.commits} commit${hint.commits === 1 ? "" : "s"})`;
      if (hint.kind === "matrix") lines.push(`   - ${hint.workflow}: a CPU leg of ${hint.gpuJob}'s own matrix failed first; \`strategy.fail-fast\` (on unless set to false) cancels the other legs, or split the CPU legs into a job the GPU legs need ${where}`);
      else lines.push(`   - ${hint.workflow}: give ${hint.gpuJob} \`needs: [${hint.cpuJob}]\` ${where}`);
    }
  }
  lines.push(`   In other workflows: ${hoursText(failFast.otherWorkflowHours)}. GitHub Actions cannot make a job wait for another workflow.`);
  if (failFast.watch.length) {
    lines.push("   Checks worth watching (fail for real, rarely flaky, usually done before the GPU jobs end):");
    for (const w of failFast.watch) {
      lines.push(`   - ${w.name}: on ${Math.round(w.seenShare * 100)}% of GPU commits, failed on ${w.failures} (${w.flakyFailures} flaky), done after ${w.medianFinishMinutes} min${w.mode === "hold" ? ", before the GPU jobs usually start" : ""}`);
    }
    lines.push(`   On this history, stopping GPU jobs when one of them failed would have saved ${hoursText(failFast.watchSavedHours)} (${usdText(failFast.watchUsd)}); ` +
      `${failFast.wrongStops} of ${failFast.stoppedJobs} stopped GPU jobs would have been stopped wrongly (the check passed on a rerun).`);
  } else lines.push("   No CPU check qualifies for a watch list: none fails often enough, reliably enough and early enough.");
  const missed = failFast.missed.rare + failFast.missed.flaky + failFast.missed.late;
  if (missed) lines.push(`   Failed-for-good checks not on the list: ${failFast.missed.rare} too rare, ${failFast.missed.flaky} too flaky, ${failFast.missed.late} usually done too late.`);

  lines.push("", "This report changes nothing. Across 22 repositories, stopping GPU jobs automatically on a watch list saved 5.5% of GPU-job hours,",
    "with 17% of stops wrong (DiffCI study 11c), so DiffCI suggests and you decide. Dollar figures are modelled list prices, not your bill.");
  return lines.join("\n");
}

export interface CollectGpuGateOptions {
  repository: string;
  get: GitHubGet;
  days?: number;
  runsPerWorkflow?: number;
  /** Only workflows whose file path or name contains this. */
  workflow?: string;
  now?: Date;
  log?: (line: string) => void;
}

const PROBE_RUNS = 5;
/** Runs that waited for approval or never started have no jobs to look at (fork PRs on LlamaFactory, 2026-12-13). */
const IDLE_CONCLUSIONS = new Set(["action_required", "skipped", "startup_failure", "stale"]);

async function pages<T>(get: GitHubGet, path: string, key: string, cap: number): Promise<T[] | undefined> {
  const out: T[] = [];
  for (let page = 1; page <= cap; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const { status, body } = await get(`${path}${sep}per_page=100&page=${page}`);
    if (status !== 200) return page === 1 ? undefined : out;
    const batch = ((body as Record<string, unknown>)?.[key] as T[] | undefined) ?? [];
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

function toJob(j: any): GpuGateJob {
  return {
    id: j.id, name: String(j.name ?? ""), labels: Array.isArray(j.labels) ? j.labels.map(String) : [], attempt: j.run_attempt ?? 1, runnerId: typeof j.runner_id === "number" ? j.runner_id : null,
    startedAt: j.started_at ?? null, completedAt: j.completed_at ?? null, conclusion: j.conclusion ?? null,
  };
}

/** Reads the window's pull request runs, finds the GPU workflows, and samples their jobs and commits. */
export async function collectGpuGate(options: CollectGpuGateOptions): Promise<GpuGateData> {
  const { repository, get } = options;
  const log = options.log ?? (() => undefined);
  const days = options.days ?? 30;
  const perWorkflow = options.runsPerWorkflow ?? 60;
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const data: GpuGateData = { repository, days, since, until: now.toISOString().slice(0, 10), gpuWorkflows: [], runs: [], jobs: {}, checks: {}, workflowFiles: {}, stoppedEarly: null };
  const readJobs = async (runId: number) => {
    if (data.jobs[runId]) return data.jobs[runId];
    const jobs = await pages<any>(get, `repos/${repository}/actions/runs/${runId}/jobs?filter=all`, "jobs", 3);
    if (jobs) data.jobs[runId] = jobs.map(toJob);
    return data.jobs[runId];
  };

  try {
    const first = await get(`repos/${repository}/actions/runs?event=pull_request&status=completed&created=%3E%3D${since}&per_page=100&page=1`);
    if (first.status === 404) throw new Error(`${repository} not found, or its Actions history is not visible to this token`);
    if (first.status !== 200) throw new Error(`listing workflow runs failed (HTTP ${first.status})`);
    const listed: any[] = [...(((first.body as any)?.workflow_runs as any[]) ?? [])];
    for (let page = 2; listed.length === (page - 1) * 100 && page <= 10; page++) {
      const { status, body } = await get(`repos/${repository}/actions/runs?event=pull_request&status=completed&created=%3E%3D${since}&per_page=100&page=${page}`);
      if (status !== 200) break;
      listed.push(...(((body as any)?.workflow_runs as any[]) ?? []));
    }
    const byWorkflow = new Map<number, any[]>();
    for (const r of listed) byWorkflow.set(r.workflow_id, [...(byWorkflow.get(r.workflow_id) ?? []), r]);
    const filter = options.workflow?.toLowerCase();
    const candidates = [...byWorkflow.entries()]
      .filter(([, list]) => !filter || list.some((r) => String(r.path ?? "").toLowerCase().includes(filter) || String(r.name ?? "").toLowerCase().includes(filter)))
      .sort((a, b) => b[1].length - a[1].length);
    log(`${listed.length} pull request runs in the last ${days} days across ${byWorkflow.size} workflows. Looking for GPU jobs...`);

    const toRun = (r: any): GpuGateRun => ({ id: r.id, workflowId: r.workflow_id, workflowName: String(r.name ?? ""), workflowPath: String(r.path ?? "").replace(/@.*$/, ""), headSha: r.head_sha, createdAt: r.created_at });
    for (const [workflowId, list] of candidates) {
      const ran = list.filter((r) => !IDLE_CONCLUSIONS.has(r.conclusion));
      const probes = [0, 0.5, 1, 0.25, 0.75].map((f) => ran[Math.round(f * (ran.length - 1))]).filter((r, i, all) => r && all.indexOf(r) === i).slice(0, PROBE_RUNS);
      let gpu = false;
      for (const r of probes) {
        const jobs = await readJobs(r.id);
        data.runs.push(toRun(r));
        if (jobs?.some((j) => isGpuRunner(j.labels))) { gpu = true; break; }
      }
      if (!gpu) continue;
      const head = list[0];
      const counted = await get(`repos/${repository}/actions/workflows/${workflowId}/runs?event=pull_request&status=completed&created=%3E%3D${since}&per_page=1`);
      const total = counted.status === 200 ? Number((counted.body as any)?.total_count ?? list.length) : list.length;
      data.gpuWorkflows.push({ id: workflowId, name: String(head.name ?? ""), path: toRun(head).workflowPath, runsInWindow: Math.max(total, list.length) });
    }
    log(`GPU workflows: ${data.gpuWorkflows.map((w) => w.path).join(", ") || "none"}.`);

    for (const workflow of data.gpuWorkflows) {
      const list = byWorkflow.get(workflow.id)!;
      const step = Math.max(1, Math.floor(list.length / perWorkflow));
      const sample = list.filter((_, i) => i % step === 0).slice(0, perWorkflow);
      log(`Reading the jobs of ${sample.length} runs of ${workflow.path}...`);
      for (const r of sample) {
        if (!data.runs.some((run) => run.id === r.id)) data.runs.push(toRun(r));
        await readJobs(r.id);
      }
    }

    const gpuIds = new Set(data.gpuWorkflows.map((w) => w.id));
    const shas = [...new Set(data.runs.filter((r) => gpuIds.has(r.workflowId) && data.jobs[r.id]?.some((j) => isGpuRunner(j.labels) && j.conclusion !== "skipped")).map((r) => r.headSha))];
    log(`Reading the checks on ${shas.length} commits that ran GPU jobs...`);
    for (const sha of shas) {
      const checks = await pages<any>(get, `repos/${repository}/commits/${sha}/check-runs?filter=all`, "check_runs", 3);
      if (checks) data.checks[sha] = checks.map((c) => ({ id: c.id, name: String(c.name ?? ""), app: c.app?.slug ?? null, startedAt: c.started_at ?? null, completedAt: c.completed_at ?? null, conclusion: c.conclusion ?? null }));
    }

    for (const workflow of data.gpuWorkflows) {
      if (!workflow.path || data.workflowFiles[workflow.path] !== undefined) continue;
      const { status, body } = await get(`repos/${repository}/contents/${workflow.path.split("/").map(encodeURIComponent).join("/")}`);
      const content = (body as any)?.content;
      if (status === 200 && typeof content === "string") data.workflowFiles[workflow.path] = Buffer.from(content, "base64").toString("utf8");
    }
  } catch (error) {
    if (!(error instanceof StopCollection)) throw error;
    data.stoppedEarly = error.message;
  }
  return data;
}

export const GPU_GATE_USAGE = `Usage: diffci gpu-gate suggest <owner/repo> [--days <n>] [--runs <n>] [--workflow <file>]
                          [--json <file>] [--out <file>] [--data <file>] [--from <file>]
Where a repository's GPU CI time goes on pull requests, and the workflow changes that would cut the waste:
timeout-minutes for GPU jobs that hang, needs: lines, and the CPU checks worth watching. Reads GitHub Actions
history (read-only, paced) and changes nothing. Needs a GitHub token: GITHUB_TOKEN, GH_TOKEN, or a signed-in
gh CLI. --days: the window (default 30, max 90). --runs: runs sampled per GPU workflow (default 60, max 300).
--workflow: only workflows whose file or name contains this. --json: the full report. --out: the watch list
as a file (diffci-gpu-gate.json). --data: save what was read, to recompute the report later with --from.`;

/** Entry point for `diffci gpu-gate`. Returns the exit code: 0 on a report, 2 on bad input or errors. */
export async function runGpuGateCommand(args: string[], env: NodeJS.ProcessEnv = process.env, deps: { get?: GitHubGet; now?: Date } = {}): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "--help" || sub === "-h" || sub === undefined) { console.log(GPU_GATE_USAGE); return sub === undefined ? 2 : 0; }
  if (sub !== "suggest") { console.error(`Unknown gpu-gate command: ${sub}. Only \`suggest\` exists: DiffCI does not hold or cancel GPU jobs.\n\n${GPU_GATE_USAGE}`); return 2; }
  let repository: string | undefined;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--help" || arg === "-h") { console.log(GPU_GATE_USAGE); return 0; }
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (!["days", "runs", "workflow", "json", "out", "data", "from"].includes(name)) { console.error(`Unsupported gpu-gate argument: --${name}\n\n${GPU_GATE_USAGE}`); return 2; }
      const value = inline ?? rest[++i];
      if (value === undefined) { console.error(`--${name} needs a value`); return 2; }
      flags[name] = value;
    } else if (!repository) repository = arg;
    else { console.error(`Unexpected argument: ${arg}\n\n${GPU_GATE_USAGE}`); return 2; }
  }
  const days = flags.days === undefined ? 30 : Number(flags.days);
  if (!Number.isInteger(days) || days < 1 || days > 90) { console.error("--days must be a whole number from 1 to 90"); return 2; }
  const runs = flags.runs === undefined ? 60 : Number(flags.runs);
  if (!Number.isInteger(runs) || runs < 1 || runs > 300) { console.error("--runs must be a whole number from 1 to 300"); return 2; }

  try {
    let data: GpuGateData;
    if (flags.from) {
      const { readFileSync } = await import("node:fs");
      data = JSON.parse(readFileSync(flags.from, "utf8")) as GpuGateData;
    } else {
      if (!repository || !REPOSITORY.test(repository)) { console.error(`gpu-gate suggest needs a repository as owner/name.\n\n${GPU_GATE_USAGE}`); return 2; }
      let get = deps.get;
      if (!get) {
        const token = resolveGitHubToken(env);
        if (!token) { console.error("gpu-gate needs a GitHub token: set GITHUB_TOKEN or GH_TOKEN, or sign in with `gh auth login`. Unauthenticated access allows only 60 calls an hour."); return 2; }
        get = githubClient(token);
      }
      data = await collectGpuGate({ repository, get, days, runsPerWorkflow: runs, workflow: flags.workflow, now: deps.now, log: (line) => console.error(line) });
      if (flags.data) writeFileSync(flags.data, `${JSON.stringify(data)}\n`);
    }
    const report = analyseGpuGate(data);
    console.log(formatGpuGateReport(report));
    if (flags.json) writeFileSync(flags.json, `${JSON.stringify(report, null, 2)}\n`);
    if (flags.out) writeFileSync(flags.out, `${JSON.stringify(watchFile(report), null, 2)}\n`);
    return 0;
  } catch (error) {
    console.error(`DiffCI gpu-gate failed: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
