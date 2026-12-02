// SPDX-License-Identifier: MIT
/**
 * Offline replay for DiffCI/core#354: can an earlier *gate-check* pass be reused when the
 * check's bounded inputs have the same snapshot-tree contents?
 *
 * This is intentionally a measurement tool, not the production cache. It never starts a
 * repository command, creates a worktree, changes an index, or writes under `--repo`. Every
 * historical file comes from `git ls-tree` / `git cat-file` for the outcome record's tree SHA.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { boundedCheckInputs, isCheckConfigurationPath, type BoundedCheckInputs } from "../src/planner/check-inputs.js";
import type { NarrowingInput } from "../src/planner/check-narrowing.js";
import { discoverGateChecks, workflowGateScripts, type GateCheck } from "../src/planner/pipeline-steps.js";

const OUTCOME_SCHEMA = "diffci.outcome.v1";
const SHA = /^[0-9a-f]{40}$/;

export interface OutcomeCheck {
  id?: unknown;
  decision?: unknown;
  status?: unknown;
  wall_ms?: unknown;
  command?: unknown;
}

export interface OutcomeRow {
  schema?: unknown;
  produced_at?: unknown;
  tree_sha?: unknown;
  verification?: unknown;
  diffci_version?: unknown;
  node_version?: unknown;
  checks?: unknown;
}

export interface TreeEntry {
  mode: string;
  type: string;
  object: string;
  path: string;
}

export interface InputDigest {
  digest: string;
  entries: number;
}

export interface InputDigestFailure {
  reason: string;
}

export interface CheckReuseReplayOptions {
  /** Root of the already-existing repository whose local outcome log is replayed. */
  repoPath: string;
  /** Defaults to `<git common dir>/diffci/outcomes.jsonl` when it can be found. */
  outcomeLogPath?: string;
}

export interface ReplayReason {
  reason: string;
  checks: number;
  wall_ms: number;
}

export interface ReplayCheckSummary {
  id: string;
  passed_checks: number;
  passed_wall_ms: number;
  modeled_checks: number;
  reusable_checks: number;
  reusable_wall_ms: number;
}

export interface CheckReuseReplay {
  schema: "diffci.check-reuse-replay.v1";
  repository: string;
  outcome_log: string;
  /** The replay reads these historical snapshot trees and no checkout contents. */
  trees: { records: number; resolved: number; unavailable: number };
  checks: {
    observed: number;
    passed: number;
    passed_wall_ms: number;
    modeled: number;
    reusable: number;
    reusable_wall_ms: number;
    reusable_percent_of_passed_wall: number;
  };
  by_check: ReplayCheckSummary[];
  reasons: ReplayReason[];
  limitations: string[];
}

interface Snapshot {
  entries: TreeEntry[];
  byPath: Map<string, TreeEntry>;
  texts: Map<string, string | undefined>;
}

interface HistoricalTreeContext {
  input: NarrowingInput;
  checks: GateCheck[];
  manager: string;
}

interface LoggedCheck {
  id: string;
  decision: "RUN" | "NARROWED" | "SKIP" | string;
  status: "passed" | "failed" | "timed_out" | "not_run" | "skipped" | string;
  command: string;
  wallMs?: number;
}

interface LoggedRun {
  producedAt: string;
  treeSha: string;
  verification: string;
  diffciVersion?: string;
  nodeVersion?: string;
  checks: LoggedCheck[];
  order: number;
}

interface TerminalResult {
  status: "passed" | "failed" | "timed_out" | "untrusted";
  treeSha: string;
  producedAt: string;
}

interface CheckTotals {
  passed: number;
  passedWallMs: number;
  modeled: number;
  reusable: number;
  reusableWallMs: number;
}

function gitText(repoPath: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd: repoPath, encoding: "utf8", windowsHide: true, maxBuffer: 128 * 1024 * 1024 });
}

function gitBuffer(repoPath: string, args: readonly string[], input?: string): Buffer {
  return execFileSync("git", [...args], { cwd: repoPath, encoding: "buffer", windowsHide: true, maxBuffer: 128 * 1024 * 1024, ...(input === undefined ? {} : { input }) }) as Buffer;
}

function text(bytes: Buffer): string | undefined {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
}

function parseTree(repoPath: string, treeSha: string): Snapshot | undefined {
  if (!SHA.test(treeSha)) return undefined;
  try {
    const raw = gitBuffer(repoPath, ["ls-tree", "-r", "-z", treeSha]);
    const entries: TreeEntry[] = [];
    for (const field of raw.toString("utf8").split("\0")) {
      if (!field) continue;
      const tab = field.indexOf("\t");
      if (tab < 0) return undefined;
      const [mode, type, object] = field.slice(0, tab).split(" ");
      const path = field.slice(tab + 1);
      if (!mode || !type || !object || !path || !SHA.test(object)) return undefined;
      entries.push({ mode, type, object, path });
    }
    return { entries, byPath: new Map(entries.map((entry) => [entry.path, entry])), texts: new Map() };
  } catch {
    return undefined;
  }
}

function readTreeText(repoPath: string, snapshot: Snapshot, path: string, blobTexts: Map<string, string | undefined>): string | undefined {
  if (snapshot.texts.has(path)) return snapshot.texts.get(path);
  const entry = snapshot.byPath.get(path);
  if (!entry || entry.type !== "blob" || entry.mode === "120000") {
    snapshot.texts.set(path, undefined);
    return undefined;
  }
  if (blobTexts.has(entry.object)) {
    const cached = blobTexts.get(entry.object);
    snapshot.texts.set(path, cached);
    return cached;
  }
  let value: string | undefined;
  try { value = text(gitBuffer(repoPath, ["cat-file", "blob", entry.object])); } catch { value = undefined; }
  blobTexts.set(entry.object, value);
  snapshot.texts.set(path, value);
  return value;
}

/**
 * Populate the small, likely-to-be-read script/config subset in one `git cat-file --batch` call.
 * Git object IDs make this cache safe across snapshot trees and substantially reduce replay time
 * without reading the checkout or every source blob in a large monorepo.
 */
function prefetchReplayTexts(repoPath: string, snapshot: Snapshot, blobTexts: Map<string, string | undefined>): void {
  const candidates = snapshot.entries.filter((entry) => entry.type === "blob" && entry.mode !== "120000" && (
    entry.path === "package.json"
    || /^\.github\/workflows\/[^/]+\.ya?ml$/.test(entry.path)
    || /^(?:scripts|tools)\/.*\.[cm]?[jt]sx?$/.test(entry.path)
    || isCheckConfigurationPath(entry.path)
  ));
  const unknown = unique(candidates.map((entry) => entry.object).filter((object) => !blobTexts.has(object)));
  if (unknown.length) {
    try {
      const output = gitBuffer(repoPath, ["cat-file", "--batch"], `${unknown.join("\n")}\n`);
      let offset = 0;
      for (const object of unknown) {
        const headerEnd = output.indexOf(10, offset);
        if (headerEnd < 0) { blobTexts.set(object, undefined); continue; }
        const header = output.subarray(offset, headerEnd).toString("utf8").split(" ");
        offset = headerEnd + 1;
        const size = header[1] === "blob" ? Number(header[2]) : NaN;
        if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length) {
          blobTexts.set(object, undefined);
          continue;
        }
        blobTexts.set(object, text(output.subarray(offset, offset + size)));
        offset += size + 1; // `--batch` emits one newline after every object body.
      }
    } catch {
      // The lazy reader below still makes the replay useful if one batch cannot be read.
    }
  }
  for (const entry of candidates) if (blobTexts.has(entry.object)) snapshot.texts.set(entry.path, blobTexts.get(entry.object));
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/**
 * Canonical content key for one bounded model and one historical snapshot tree. The model itself
 * is serialized too: an empty directory or a newly discovered configuration file cannot collide
 * with a different declared input set. Symlinks and gitlinks are deliberately refused.
 */
export function digestCheckInputs(model: BoundedCheckInputs, entries: readonly TreeEntry[]): InputDigest | InputDigestFailure {
  const direct = new Set(model.files);
  const config = new Set(model.configuration);
  const directories = unique(model.directories);
  const selected = entries.filter((entry) => direct.has(entry.path) || config.has(entry.path)
    || directories.some((directory) => entry.path === directory || entry.path.startsWith(`${directory}/`)));
  if (model.files.some((path) => !entries.some((entry) => entry.path === path))) return { reason: "declared_input_missing" };
  if (model.configuration.some((path) => !entries.some((entry) => entry.path === path))) return { reason: "declared_configuration_missing" };
  const unsafe = selected.find((entry) => entry.type !== "blob" || entry.mode === "120000" || !["100644", "100755"].includes(entry.mode));
  if (unsafe) return { reason: "symlink_or_gitlink_input" };
  const manifest = [
    "diffci.check-input-digest.v1",
    `kind\0${model.kind}`,
    ...unique(model.files).map((path) => `file\0${path}`),
    ...directories.map((path) => `directory\0${path}`),
    ...unique(model.configuration).map((path) => `configuration\0${path}`),
    ...selected.sort((a, b) => a.path.localeCompare(b.path)).map((entry) => `blob\0${entry.mode}\0${entry.object}\0${entry.path}`),
  ].join("\n");
  return { digest: createHash("sha256").update(manifest).digest("hex"), entries: selected.length };
}

function parseLog(path: string): LoggedRun[] {
  if (!existsSync(path)) return [];
  const runs: LoggedRun[] = [];
  readFileSync(path, "utf8").split("\n").forEach((line, order) => {
    if (!line.trim()) return;
    let row: OutcomeRow;
    try { row = JSON.parse(line) as OutcomeRow; } catch { return; }
    if (row.schema !== OUTCOME_SCHEMA || typeof row.produced_at !== "string" || typeof row.tree_sha !== "string" || !SHA.test(row.tree_sha)) return;
    const checks = Array.isArray(row.checks) ? row.checks.flatMap((value): LoggedCheck[] => {
      if (!value || typeof value !== "object") return [];
      const check = value as OutcomeCheck;
      return typeof check.id === "string" && typeof check.decision === "string" && typeof check.status === "string" && typeof check.command === "string"
        ? [{ id: check.id, decision: check.decision, status: check.status, command: check.command,
          ...(typeof check.wall_ms === "number" && Number.isFinite(check.wall_ms) && check.wall_ms >= 0 ? { wallMs: check.wall_ms } : {}) }]
        : [];
    }) : [];
    runs.push({ producedAt: row.produced_at, treeSha: row.tree_sha, verification: typeof row.verification === "string" ? row.verification : "unknown",
      ...(typeof row.diffci_version === "string" ? { diffciVersion: row.diffci_version } : {}),
      ...(typeof row.node_version === "string" ? { nodeVersion: row.node_version } : {}), checks, order });
  });
  return runs.sort((a, b) => Date.parse(a.producedAt) - Date.parse(b.producedAt) || a.order - b.order);
}

function packageManager(snapshot: Snapshot, read: (path: string) => string | undefined): string {
  const manifest = read("package.json");
  try {
    const declared = JSON.parse(manifest ?? "") as { packageManager?: unknown };
    const name = typeof declared.packageManager === "string" ? declared.packageManager.split("@")[0] : undefined;
    if (name === "pnpm" || name === "yarn" || name === "bun") return name;
  } catch { /* Package scripts are unavailable below. */ }
  if (snapshot.byPath.has("pnpm-lock.yaml")) return "pnpm";
  if (snapshot.byPath.has("yarn.lock")) return "yarn";
  if (snapshot.byPath.has("bun.lock") || snapshot.byPath.has("bun.lockb")) return "bun";
  return "npm";
}

function scriptsFromSnapshot(read: (path: string) => string | undefined): Record<string, string> | undefined {
  try {
    const manifest = JSON.parse(read("package.json") ?? "") as { scripts?: unknown };
    if (!manifest.scripts || typeof manifest.scripts !== "object") return undefined;
    return Object.fromEntries(Object.entries(manifest.scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return undefined;
  }
}

function executionCommand(check: GateCheck, manager: string): string {
  return check.runsScript
    ? `${manager} run ${check.script}`
    : /^(?:npm|pnpm|yarn|bun|npx|node)\s/.test(check.command) ? check.command : `npx --no-install ${check.command}`;
}

function historicalTreeContext(repoPath: string, snapshot: Snapshot, blobTexts: Map<string, string | undefined>): HistoricalTreeContext | string {
  const files = snapshot.entries.filter((entry) => entry.type === "blob" && entry.mode !== "120000").map((entry) => entry.path);
  const read = (path: string) => readTreeText(repoPath, snapshot, path, blobTexts);
  const scripts = scriptsFromSnapshot(read);
  if (!scripts) return "package_scripts_unavailable";
  const workflowTexts = files.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)).flatMap((path) => {
    const value = read(path);
    return value === undefined ? [] : [value];
  });
  const workflowScripts = workflowGateScripts(workflowTexts, scripts);
  const discovered = workflowScripts.length ? discoverGateChecks(scripts, { workflowScripts }) : discoverGateChecks(scripts);
  return { input: { scripts, changes: [], files, read }, checks: discovered.checks, manager: packageManager(snapshot, read) };
}

function historicalCheckModel(context: HistoricalTreeContext, logged: LoggedCheck): BoundedCheckInputs | string {
  const original = context.checks.find((check) => check.id === logged.id);
  if (!original) return "check_not_discovered_at_tree";
  let candidate: GateCheck;
  if (logged.decision === "NARROWED") {
    candidate = { ...original, runsScript: false, command: logged.command, decision: "NARROWED" };
  } else if (logged.decision === "RUN") {
    // A wrapper command such as `npm run check:routes` alone does not describe the script's
    // reads. Use the historical leaf body, but verify that it was exactly the command recorded.
    const expected = executionCommand(original, context.manager);
    if (expected !== logged.command) return "recorded_command_differs";
    candidate = original;
  } else {
    return "check_not_executed";
  }
  return boundedCheckInputs(candidate, context.input) ?? "unbounded_inputs";
}

function increment(reasons: Map<string, { checks: number; wallMs: number }>, reason: string, wallMs = 0): void {
  const value = reasons.get(reason) ?? { checks: 0, wallMs: 0 };
  value.checks += 1;
  value.wallMs += wallMs;
  reasons.set(reason, value);
}

function totalsFor(map: Map<string, CheckTotals>, id: string): CheckTotals {
  const found = map.get(id);
  if (found) return found;
  const created = { passed: 0, passedWallMs: 0, modeled: 0, reusable: 0, reusableWallMs: 0 };
  map.set(id, created);
  return created;
}

/**
 * Replay one repository's local log. This function is synchronous so the command wrapper remains
 * a simple local, no-network diagnostic. It only invokes read-only Git plumbing commands.
 */
export function replayCheckReuse(options: CheckReuseReplayOptions): CheckReuseReplay {
  const repoPath = resolve(options.repoPath);
  const logPath = options.outcomeLogPath ?? join(gitText(repoPath, ["rev-parse", "--git-common-dir"]).trim(), "diffci", "outcomes.jsonl");
  const absoluteLogPath = resolve(repoPath, logPath);
  const runs = parseLog(absoluteLogPath);
  const snapshots = new Map<string, Snapshot | undefined>();
  const contexts = new Map<string, HistoricalTreeContext | string>();
  const blobTexts = new Map<string, string | undefined>();
  const modelCache = new Map<string, BoundedCheckInputs | string>();
  const latest = new Map<string, TerminalResult>();
  const reasons = new Map<string, { checks: number; wallMs: number }>();
  const byCheck = new Map<string, CheckTotals>();
  let observed = 0;
  let passed = 0;
  let passedWallMs = 0;
  let modeled = 0;
  let reusable = 0;
  let reusableWallMs = 0;
  const treeStates = new Map<string, boolean>();

  for (const run of runs) {
    let snapshot: Snapshot | undefined;
    if (!snapshots.has(run.treeSha)) snapshots.set(run.treeSha, parseTree(repoPath, run.treeSha));
    snapshot = snapshots.get(run.treeSha);
    treeStates.set(run.treeSha, snapshot !== undefined);
    if (snapshot && !contexts.has(run.treeSha)) {
      prefetchReplayTexts(repoPath, snapshot, blobTexts);
      contexts.set(run.treeSha, historicalTreeContext(repoPath, snapshot, blobTexts));
    }
    for (const check of run.checks) {
      observed += 1;
      const isPassed = check.status === "passed" && run.verification === "passed";
      const wallMs = isPassed ? check.wallMs ?? 0 : 0;
      if (isPassed) {
        passed += 1;
        passedWallMs += wallMs;
        const totals = totalsFor(byCheck, check.id);
        totals.passed += 1;
        totals.passedWallMs += wallMs;
      }
      if (!["passed", "failed", "timed_out"].includes(check.status)) {
        increment(reasons, `status_${check.status}`, wallMs);
        continue;
      }
      if (!snapshot) {
        increment(reasons, "tree_unavailable", wallMs);
        continue;
      }
      if (!run.diffciVersion || !run.nodeVersion) {
        increment(reasons, "version_missing", wallMs);
        continue;
      }
      const cacheKey = `${run.treeSha}\n${check.id}\n${check.decision}\n${check.command}`;
      if (!modelCache.has(cacheKey)) {
        const context = contexts.get(run.treeSha)!;
        modelCache.set(cacheKey, typeof context === "string" ? context : historicalCheckModel(context, check));
      }
      const model = modelCache.get(cacheKey)!;
      if (typeof model === "string") {
        increment(reasons, model, wallMs);
        continue;
      }
      const digest = digestCheckInputs(model, snapshot.entries);
      if ("reason" in digest) {
        increment(reasons, digest.reason, wallMs);
        continue;
      }
      const key = `${check.id}\n${check.command}\n${run.nodeVersion}\n${run.diffciVersion}\n${digest.digest}`;
      if (isPassed) {
        modeled += 1;
        totalsFor(byCheck, check.id).modeled += 1;
        const prior = latest.get(key);
        if (prior?.status === "passed" && prior.treeSha !== run.treeSha) {
          reusable += 1;
          reusableWallMs += wallMs;
          const totals = totalsFor(byCheck, check.id);
          totals.reusable += 1;
          totals.reusableWallMs += wallMs;
          increment(reasons, "reusable", wallMs);
        } else if (prior?.status === "failed" || prior?.status === "timed_out" || prior?.status === "untrusted") {
          increment(reasons, "newest_matching_result_not_passed", wallMs);
        } else if (prior?.treeSha === run.treeSha) {
          increment(reasons, "same_tree_only", wallMs);
        } else {
          increment(reasons, "no_prior_matching_pass", wallMs);
        }
        latest.set(key, { status: "passed", treeSha: run.treeSha, producedAt: run.producedAt });
      } else if (check.status === "failed" || check.status === "timed_out") {
        latest.set(key, { status: check.status, treeSha: run.treeSha, producedAt: run.producedAt });
      } else {
        latest.set(key, { status: "untrusted", treeSha: run.treeSha, producedAt: run.producedAt });
      }
    }
  }

  return {
    schema: "diffci.check-reuse-replay.v1",
    repository: repoPath,
    outcome_log: absoluteLogPath,
    trees: { records: treeStates.size, resolved: [...treeStates.values()].filter(Boolean).length, unavailable: [...treeStates.values()].filter((value) => !value).length },
    checks: {
      observed,
      passed,
      passed_wall_ms: passedWallMs,
      modeled,
      reusable,
      reusable_wall_ms: reusableWallMs,
      reusable_percent_of_passed_wall: passedWallMs === 0 ? 0 : Math.round((reusableWallMs / passedWallMs) * 10_000) / 100,
    },
    by_check: [...byCheck].map(([id, totals]) => ({
      id,
      passed_checks: totals.passed,
      passed_wall_ms: totals.passedWallMs,
      modeled_checks: totals.modeled,
      reusable_checks: totals.reusable,
      reusable_wall_ms: totals.reusableWallMs,
    })).sort((a, b) => b.reusable_wall_ms - a.reusable_wall_ms || a.id.localeCompare(b.id)),
    reasons: [...reasons].map(([reason, totals]) => ({ reason, checks: totals.checks, wall_ms: totals.wallMs }))
      .sort((a, b) => b.wall_ms - a.wall_ms || b.checks - a.checks || a.reason.localeCompare(b.reason)),
    limitations: [
      "Read-only replay: no repository check, test command, checkout, index update or network request was run.",
      "Only static repository scripts and concrete narrowed ESLint/Prettier commands receive a bounded input model; all other checks are counted as unmodelled.",
      "Historical rows without a resolvable snapshot tree, DiffCI version or Node version cannot establish a reusable key.",
      "A source is an actual check pass from an overall passing verification. The newest same-key failure, timeout or untrusted run prevents reuse of an older pass.",
      "Like existing same-tree reuse, a snapshot key cannot observe changes to dependencies or other ignored runtime state that Git did not capture.",
    ],
  };
}
