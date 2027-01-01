// SPDX-License-Identifier: MIT
/**
 * Can this GitHub Actions workflow run the repository's tests? (2026-10-21.)
 *
 * WHY. Any change under `.github/workflows/` forced full validation: 48 of 132 verification receipts in one
 * dogfood repository and 25 of 124 in the other. A workflow that runs tests defines the environment the suite
 * runs in, so a change to it can affect every test and full validation is right. A workflow that only
 * deploys, publishes, scans or labels cannot change a test outcome; tests observe it only by reading the
 * file, which the reference resolver (src/repo/file-references.ts) handles like any other data file.
 *
 * THE QUESTION ANSWERED HERE IS ONE-SIDED. `true` means "may run tests" and is the answer whenever the
 * file cannot be read with confidence: unparseable YAML, a reusable workflow, a local or unrecognised
 * action, a test runner anywhere on a command line, an npm script whose closure reaches tests, or an
 * interpreter executing a repository file (which may itself run tests). Only a workflow made entirely
 * of recognised non-test steps answers `false`.
 */
import { parse } from "yaml";
import { testScriptClosure } from "./file-references.js";

/** Actions known not to execute repository tests. Anything else is assumed to. */
const NON_TEST_ACTIONS = [
  "actions/checkout", "actions/setup-node", "actions/setup-go", "actions/setup-java", "actions/setup-python",
  "actions/cache", "actions/upload-artifact", "actions/download-artifact", "actions/configure-pages",
  "actions/upload-pages-artifact", "actions/deploy-pages", "actions/attest-build-provenance", "actions/labeler",
  "actions/create-github-app-token", "actions/stale", "actions/first-interaction", "github/codeql-action/",
  "pnpm/action-setup", "oven-sh/setup-bun", "denoland/setup-deno", "softprops/action-gh-release", "peter-evans/create-pull-request",
  "peter-evans/create-or-update-comment", "aws-actions/configure-aws-credentials", "google-github-actions/auth",
  "google-github-actions/setup-gcloud", "azure/login", "dependabot/fetch-metadata", "cloudflare/wrangler-action",
  // DiffCI's own observer Action only analyses; it runs no repository command (action.yml).
  "diffci/core",
];

/** Actions a test job may use to prepare its checkout without becoming an opaque test runner. */
const TEST_SETUP_ACTIONS = [
  "actions/checkout", "actions/setup-node", "actions/setup-go", "actions/setup-java", "actions/setup-python",
  "actions/cache", "pnpm/action-setup", "oven-sh/setup-bun", "denoland/setup-deno",
];

/** Deno subcommands that run no repository code. Every other one counts as running tests: `deno task` names a
 * task DiffCI does not read here, and `deno run`, `bench`, `eval` and `x` run code that may (#616). */
const DENO_NON_TEST = new Set(["fmt", "lint", "check", "publish", "install", "cache", "doc", "types", "upgrade", "add", "remove", "outdated", "coverage"]);
const DENO_WORD = /(?<![\w.@-])(?:deno(?:\.exe)?|dx)(?=[\s"')};&|]|$)/g;

/** A `shell:` that hands the step's script to Deno. */
const DENO_SHELL = /^\s*(?:-\s+)?["']?shell["']?\s*:.*\bdeno\b/m;

/** Whether a command line may run repository code with Deno. */
function denoMayRunTests(text: string): boolean {
  const joined = text.replace(/\\\r?\n/g, " ");
  for (const match of joined.matchAll(DENO_WORD)) {
    const rest = /^[^\r\n;&|]*/.exec(joined.slice(match.index + match[0].length))![0].replace(/^["')}]+/, "");
    const words = rest.trim().split(/\s+/).filter((word) => word && word !== "-q" && word !== "--quiet");
    if (match[0] === "dx") { if (words.length) return true; continue; }
    // `npm install -g deno` names it without running it; `… | deno` runs what it is given.
    if (!words.length) { if (/\|\s*(?:\S*\/)?$/.test(joined.slice(0, match.index))) return true; continue; }
    if (/^(?:--version|-V|--help|-h)$/.test(words[0]!)) continue;
    // A flag before the subcommand can take a value, so the next word may not be the subcommand.
    if (!DENO_NON_TEST.has(words[0]!)) return true;
  }
  return false;
}
/** DiffCI subcommands that run no tests. `verify`, `check`, `pilot` and `enforce-misses` do, so `diffci`
 * followed by anything else stays a test runner (2026-10-29: DiffCI's own observation workflows were
 * 60 of 65 workflow-triggered fallbacks in one dogfood repository's telemetry). */
const DIFFCI_NON_TEST_COMMAND = /\bdiffci["']?(?:\s+-\S*)*\s+(?:observe|init|version|telemetry|pilot-packet|verify-workflow|validate-specs|mcp)\b/g;

/** `diffci` invoked with a subcommand still present after removing the non-test ones. */
const DIFFCI_COMMAND = /\bdiffci["']?(?:\s+-\S*)*\s+[a-z][\w-]*/;

/** A job whose `if` is the literal false never runs (a retired workflow kept for its history). */
function jobDisabled(job: object): boolean {
  const condition = (job as { if?: unknown }).if;
  return condition === false || (typeof condition === "string" && /^\s*(?:\$\{\{\s*)?false(?:\s*\}\})?\s*$/.test(condition));
}
export const TEST_RUNNERS = /(?:^|[\s/"'`(;&|])(?:vitest|jest|mocha|ava|tap|playwright|cypress|karma|jasmine|pytest|tox|nox|phpunit|rspec|ctest)(?=$|[\s"'`);&|])|(?:node|tsx|bun|deno)(?:\s+-\S*)*\s+--?test\b|\b(?:go|cargo|dotnet|swift|mix|zig|blood)\s+test\b|\b(?:mvn|mvnw|gradle|gradlew|sbt|bazel|make|just)\b/;
const PACKAGE_SCRIPT = /\b(?:npm|pnpm|yarn|bun)\s+(?:(?:run|run-script|-w\s+\S+|--workspace[= ]\S+|--prefix[= ]\S+|--if-present|-r|--recursive|--silent|-s)\s+)*([\w:.-]+)/g;
const INTERPRETER_FILE = /\b(?:node|tsx|ts-node|bash|sh|zsh|pwsh|powershell|python3?|ruby|perl|deno\s+run|bun(?:\s+run)?|npx\s+(?:--\S+\s+)*tsx)\s+(?:-{1,2}[\w-]+(?:=\S+)?\s+)*\.{0,2}\/?[\w./-]+\.(?:m?[jt]s|c[jt]s|sh|ps1|py|rb|pl)\b|(?:^|[\s;&|])\.{1,2}\/[\w./-]+/;
const PACKAGE_MANAGER_BUILTINS = new Set(["ci", "install", "i", "add", "remove", "uninstall", "publish", "pack", "version", "view", "info", "whoami", "login", "config", "cache", "audit", "outdated", "ls", "list", "exec", "dlx", "init", "create", "link", "prune", "dedupe", "rebuild", "set-script", "pkg", "fund", "doctor", "help", "--version", "-v"]);

/** `strict` asks only whether the command runs a test runner or the test script; otherwise running any
 * repository file also counts, because that file may run tests itself. */
function commandRunsTests(text: string, scripts: Readonly<Record<string, string>>, seen: Set<string> = new Set(), strict = false): boolean {
  text = text.replace(DIFFCI_NON_TEST_COMMAND, " ");
  // `diffci` runs tests only as a command with a remaining subcommand (verify, check, pilot, ...); as a
  // path segment (`--prefix "$RUNNER_TEMP/diffci"`) it runs nothing.
  if (DIFFCI_COMMAND.test(text)) return true;
  if (denoMayRunTests(text)) return true;
  if (TEST_RUNNERS.test(text) || (!strict && INTERPRETER_FILE.test(text))) return true;
  for (const match of text.matchAll(PACKAGE_SCRIPT)) {
    const name = match[1] ?? "";
    // `npm run ci` is the script, `npm ci` the install. yarn has fewer commands of its own (`yarn ci` runs the
    // script), so there a declared script is read whatever its name.
    const script = /\srun(?:-script)?\s/.test(match[0]) || (match[0].startsWith("yarn") && typeof scripts[name] === "string");
    if (!name || seen.has(name) || (!script && PACKAGE_MANAGER_BUILTINS.has(name))) continue;
    if (name === "test" || name === "t" || name.startsWith("test:")) return true;
    if (typeof scripts[name] !== "string") return true;
    seen.add(name);
    if (commandRunsTests(scripts[name] ?? "", scripts, seen, strict)) return true;
    for (const hook of [`pre${name}`, `post${name}`]) if (typeof scripts[hook] === "string" && commandRunsTests(scripts[hook] ?? "", scripts, seen, strict)) return true;
  }
  return false;
}

/** Inputs that only choose a cache entry: actions/cache's `key` and `restore-keys`, setup-node's
 * `cache-dependency-path`. A file named there (`hashFiles('pnpm-lock.yaml')`) decides which cached
 * store is restored, and the install that follows still installs what the lockfile says, so it does
 * not reach the tests. A cache `path` is different: restoring into it can replace the file. */
const CACHE_KEY_INPUTS: Record<string, readonly string[]> = {
  "actions/cache": ["key", "restore-keys"],
  "actions/cache/restore": ["key", "restore-keys"],
  "actions/setup-node": ["cache-dependency-path"],
};

/** A step as text, for asking whether it names a file, without the inputs that only pick a cache entry (#350). */
function stepText(step: unknown): string {
  if (!step || typeof step !== "object") return JSON.stringify(step);
  const { uses, with: inputs } = step as { uses?: unknown; with?: unknown };
  const keys = typeof uses === "string" ? CACHE_KEY_INPUTS[uses.split("@")[0]!.toLowerCase()] : undefined;
  if (!keys || !inputs || typeof inputs !== "object" || Array.isArray(inputs)) return JSON.stringify(step);
  const kept = Object.fromEntries(Object.entries(inputs).filter(([name]) => !keys.includes(name)));
  return JSON.stringify({ ...step, with: kept });
}

/**
 * Can something a workflow names reach the test suite through that workflow? (2026-10-21.)
 *
 * A workflow step that names a file can only influence test results by preparing what a LATER step in
 * the same job runs tests against. A check script run as its own CI step is required CI, which stays
 * authoritative, not part of the suite DiffCI selects from. One dogfood repository's deploy workflow runs two such
 * checks, and counting them blocked every site HTML change in its replayed history.
 *
 * So the answer is true when a job step `names` matches is, or precedes, a step that runs the test
 * command or a test runner, or an action not known to be test-free; when a reusable-workflow job or
 * job-level configuration names it in a job that runs tests; and whenever the YAML cannot be read.
 */
export function workflowFeedsTests(workflowText: string, names: RegExp | ((text: string) => boolean), scripts: Readonly<Record<string, string>> = {}): boolean {
  let document: unknown;
  try { document = parse(workflowText); } catch { return true; }
  if (!document || typeof document !== "object" || DENO_SHELL.test(workflowText)) return true;
  // A word-level matcher reads steps as JSON text, whose escapes (`\n`, `\"`) would join into words.
  const named = typeof names === "function" ? (text: string) => names(text.replace(/\\[nrt]/g, " ").replace(/\\"/g, '"')) : (text: string) => names.test(text);
  const jobs = (document as { jobs?: unknown }).jobs;
  if (!jobs || typeof jobs !== "object") return named(workflowText);
  const testStep = (step: unknown): boolean => {
    if (!step || typeof step !== "object") return true;
    const { uses, run } = step as { uses?: unknown; run?: unknown };
    if (typeof uses === "string") {
      const action = uses.split("@")[0]!.toLowerCase();
      if (!NON_TEST_ACTIONS.some((known) => known.endsWith("/") ? action.startsWith(known) : action === known)) return true;
    } else if (uses !== undefined) return true;
    if (run !== undefined && typeof run !== "string") return true;
    return typeof run === "string" && commandRunsTests(run, scripts, new Set(), true);
  };
  for (const job of Object.values(jobs as Record<string, unknown>)) {
    if (!job || typeof job !== "object") return true;
    if (jobDisabled(job)) continue;
    const { steps, uses, ...configuration } = job as { steps?: unknown; uses?: unknown };
    if (uses !== undefined) { if (named(JSON.stringify(job))) return true; continue; }
    if (!Array.isArray(steps)) return true;
    const firstNaming = steps.findIndex((step) => named(stepText(step)));
    const jobRunsTests = steps.some(testStep);
    if (jobRunsTests && named(JSON.stringify(configuration))) return true;
    if (firstNaming !== -1 && steps.slice(firstNaming).some(testStep)) return true;
  }
  return false;
}

/** The `run:` commands of every job that can run (a job with literal `if: false` cannot). Unreadable YAML
 * yields none: callers use this as positive evidence only, never as proof that nothing runs. */
export function workflowRunCommands(workflowText: string): string[] {
  return workflowRunSteps(workflowText).map((step) => step.command);
}

/** workflowRunCommands with the directory each step runs in, when it or a `defaults.run` sets one. */
export function workflowRunSteps(workflowText: string): Array<{ command: string; directory?: string }> {
  let document: unknown;
  try { document = parse(workflowText); } catch { return []; }
  const jobs = document && typeof document === "object" ? (document as { jobs?: unknown }).jobs : undefined;
  if (!jobs || typeof jobs !== "object") return [];
  const defaultDirectory = (value: unknown): unknown => (value as { defaults?: { run?: { "working-directory"?: unknown } } }).defaults?.run?.["working-directory"];
  const commands: Array<{ command: string; directory?: string }> = [];
  for (const job of Object.values(jobs as Record<string, unknown>)) {
    if (!job || typeof job !== "object" || jobDisabled(job)) continue;
    const steps = (job as { steps?: unknown }).steps;
    if (!Array.isArray(steps)) continue;
    for (const step of steps) {
      const run = step && typeof step === "object" ? (step as { run?: unknown }).run : undefined;
      if (typeof run !== "string") continue;
      const directory = (step as { "working-directory"?: unknown })["working-directory"] ?? defaultDirectory(job) ?? defaultDirectory(document);
      commands.push({ command: run, ...(directory === undefined || directory === null ? {} : { directory: String(directory) }) });
    }
  }
  return commands;
}

/** True unless every job in `workflowText` is made of recognised non-test steps. */
export function workflowMayRunTests(workflowText: string | undefined, scripts: Readonly<Record<string, string>> = {}): boolean {
  if (workflowText === undefined) return true;
  let document: unknown;
  try { document = parse(workflowText); } catch { return true; }
  if (!document || typeof document !== "object" || DENO_SHELL.test(workflowText)) return true;
  const jobs = (document as { jobs?: unknown }).jobs;
  if (!jobs || typeof jobs !== "object") return true;
  for (const job of Object.values(jobs as Record<string, unknown>)) {
    if (!job || typeof job !== "object") return true;
    if (jobDisabled(job)) continue;
    const record = job as { uses?: unknown; steps?: unknown; container?: unknown; services?: unknown };
    if (record.uses !== undefined) return true;
    if (!Array.isArray(record.steps)) return true;
    for (const step of record.steps) {
      if (!step || typeof step !== "object") return true;
      const { uses, run } = step as { uses?: unknown; run?: unknown };
      if (typeof uses === "string") {
        const action = uses.split("@")[0]!.toLowerCase();
        if (!NON_TEST_ACTIONS.some((known) => known.endsWith("/") ? action.startsWith(known) : action === known)) return true;
      } else if (uses !== undefined) return true;
      if (typeof run === "string" && commandRunsTests(run, scripts)) return true;
      if (run !== undefined && typeof run !== "string") return true;
    }
  }
  return false;
}

/** A test command whose surrounding GitHub Actions job was understood statically. */
export interface WorkflowTestJob {
  job: string;
  /** A simple package-manager test invocation, retained verbatim for the CI job's environment. */
  command: string;
}

export type WorkflowChange =
  | { kind: "no-tests" }
  | { kind: "test-jobs"; jobs: WorkflowTestJob[] }
  | { kind: "unknown"; reason: string; job?: string };

type WorkflowRecord = Record<string, unknown>;
type JobInspection =
  | { kind: "no-tests" }
  | { kind: "test-jobs"; commands: string[] }
  | { kind: "unknown"; reason: string; field?: string };

function isRecord(value: unknown): value is WorkflowRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseWorkflow(text: string | undefined): WorkflowRecord | undefined {
  if (text === undefined) return undefined;
  try {
    const document: unknown = parse(text);
    return isRecord(document) ? document : undefined;
  } catch {
    return undefined;
  }
}

function sameYamlValue(left: unknown, right: unknown): boolean {
  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
}

function actionIsKnown(action: string, allowed: readonly string[]): boolean {
  const name = action.split("@")[0]!.toLowerCase();
  return allowed.some((known) => known.endsWith("/") ? name.startsWith(known) : name === known);
}

/** A workflow command we can reproduce as the test job's own test invocation, not a shell program. */
function simpleTestCommand(command: string, scripts: Readonly<Record<string, string>>): string | undefined {
  const trimmed = command.trim();
  // No quotes, substitutions, interpolation or redirection: the selected command is later executed by
  // DiffCI, so an opaque shell fragment must stay a full fallback rather than becoming report data.
  if (!/^[A-Za-z0-9_./:@=,+%?{}\[\]-]+(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*$/.test(trimmed)) return undefined;
  const match = /^(npm|pnpm|yarn|bun)\s+(?:(?:run|run-script)\s+)?([A-Za-z][\w:.-]*)(?:\s+--(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*)?$/.exec(trimmed);
  if (!match || !commandRunsTests(trimmed, scripts, new Set(), true)) return undefined;
  return trimmed;
}

function setupCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!/^[A-Za-z0-9_./:@=,+%?{}\[\]-]+(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*$/.test(trimmed)) return false;
  return /^corepack\s+enable(?:\s+--install-directory\s+[A-Za-z0-9_./-]+)?$/.test(trimmed)
    || /^(?:(?:npm|pnpm|bun)\s+(?:ci|install|i)|yarn\s+install)(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*$/.test(trimmed)
    || (/^deno\s/.test(trimmed) && !denoMayRunTests(trimmed))
    || /^(?:echo(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*|true)$/.test(trimmed);
}

/** Splits the deliberately tiny shell subset we understand. Anything more expressive is opaque. */
function runSegments(run: string): string[] | undefined {
  if (/[|`$<>()\\]/.test(run) || run.replace(/&&/g, "").includes("&")) return undefined;
  const segments = run
    .split(/&&|;|\r?\n/)
    .map((segment) => segment.replace(/\s+#.*$/, "").trim())
    .filter(Boolean);
  return segments.length > 0 ? segments : undefined;
}

function inspectWorkflowJob(value: unknown, scripts: Readonly<Record<string, string>>): JobInspection {
  if (!isRecord(value)) return { kind: "unknown", reason: "is not a mapping" };
  if (jobDisabled(value)) return { kind: "no-tests" };
  if (value.uses !== undefined) return { kind: "unknown", reason: "uses a reusable workflow" };
  const allowedJobKeys = new Set(["name", "if", "runs-on", "permissions", "env", "strategy", "steps", "timeout-minutes", "continue-on-error"]);
  const unsupportedJobKey = Object.keys(value).find((key) => !allowedJobKeys.has(key));
  if (unsupportedJobKey) return { kind: "unknown", reason: `has job field \`${unsupportedJobKey}\` DiffCI cannot model`, field: unsupportedJobKey };
  if (value.if !== undefined && value.if !== true) return { kind: "unknown", reason: "has a conditional job" };
  if (value.env !== undefined && !isRecord(value.env)) return { kind: "unknown", reason: "has a non-mapping job environment" };
  if (value.strategy !== undefined) {
    if (!isRecord(value.strategy) || Object.keys(value.strategy).some((key) => !["matrix", "fail-fast", "max-parallel"].includes(key))) {
      return { kind: "unknown", reason: "has an unsupported strategy" };
    }
  }
  if (!Array.isArray(value.steps)) return { kind: "unknown", reason: "has no step list" };

  const commands: string[] = [];
  for (const step of value.steps) {
    if (!isRecord(step)) return { kind: "unknown", reason: "has a non-mapping step" };
    const allowedStepKeys = new Set(["name", "id", "uses", "with", "env", "run", "continue-on-error", "timeout-minutes"]);
    const unsupportedStepKey = Object.keys(step).find((key) => !allowedStepKeys.has(key));
    if (unsupportedStepKey) return { kind: "unknown", reason: `has a step field \`${unsupportedStepKey}\` DiffCI cannot model` };
    if (step.env !== undefined && !isRecord(step.env)) return { kind: "unknown", reason: "has a non-mapping step environment" };
    if (step.uses !== undefined && step.run !== undefined) return { kind: "unknown", reason: "has a step with both \`uses\` and \`run\`" };
    if (typeof step.uses === "string") {
      if (!actionIsKnown(step.uses, TEST_SETUP_ACTIONS)) return { kind: "unknown", reason: `uses unrecognised action \`${step.uses}\`` };
      continue;
    }
    if (step.uses !== undefined) return { kind: "unknown", reason: "has a non-string action" };
    if (typeof step.run !== "string") return { kind: "unknown", reason: "has a step without \`uses\` or \`run\`" };
    const segments = runSegments(step.run);
    if (!segments) return { kind: "unknown", reason: "has a shell program DiffCI cannot reproduce" };
    for (const segment of segments) {
      const test = simpleTestCommand(segment, scripts);
      if (test) { commands.push(test); continue; }
      if (!setupCommand(segment)) return { kind: "unknown", reason: `runs unsupported command \`${segment}\`` };
    }
  }
  return commands.length > 0
    ? { kind: "test-jobs", commands: [...new Set(commands)] }
    : { kind: "no-tests" };
}

/**
 * Names what an edit to a job actually changed. An unmodelled field the edit left alone is why
 * the job cannot be reproduced, not what changed: a pin bump in a job with `outputs` must not read
 * as an `outputs` change.
 */
function changedJobReason(oldJob: unknown, newJob: unknown, inspection: { reason: string; field?: string }): string {
  if (!inspection.field || !isRecord(oldJob) || !isRecord(newJob)) return inspection.reason;
  const changed = [...new Set([...Object.keys(oldJob), ...Object.keys(newJob)])]
    .filter((key) => !sameYamlValue(oldJob[key], newJob[key]));
  if (changed.length === 0 || changed.includes(inspection.field)) return `changes job field \`${inspection.field}\``;
  return `changes ${changed.map((key) => `\`${key}\``).join(", ")} in a job with field \`${inspection.field}\`, which DiffCI cannot model`;
}

function installsDeno(job: unknown): boolean {
  return isRecord(job) && Array.isArray(job.steps) && job.steps.some((step) => isRecord(step) && typeof step.uses === "string" && actionIsKnown(step.uses, ["denoland/setup-deno"]));
}

function workflowJobs(document: WorkflowRecord): WorkflowRecord | undefined {
  return isRecord(document.jobs) ? document.jobs : undefined;
}

/**
 * Test commands in one current workflow job, for verifying an observation's job-scoped command before
 * it is executed. `undefined` deliberately combines no command and an unmodelled job: callers must
 * refuse either rather than trust a command from a report.
 */
export function workflowJobTestCommands(workflowText: string, job: string, scripts: Readonly<Record<string, string>> = {}): string[] | undefined {
  const document = parseWorkflow(workflowText);
  const jobs = document && workflowJobs(document);
  if (!jobs || !Object.hasOwn(jobs, job)) return undefined;
  const inspected = inspectWorkflowJob(jobs[job], scripts);
  return inspected.kind === "test-jobs" ? inspected.commands : undefined;
}

/**
 * Narrows a changed GitHub Actions workflow only when each changed job is either test-free or a small,
 * statically understood setup followed by simple package-manager test commands. This is intentionally
 * stricter than workflowMayRunTests: a job can be known to run tests without being safe to reproduce.
 */
export function classifyWorkflowChange(
  beforeText: string | undefined,
  afterText: string | undefined,
  beforeScripts: Readonly<Record<string, string>> = {},
  afterScripts: Readonly<Record<string, string>> = {},
): WorkflowChange {
  if (beforeText === undefined && afterText === undefined) return { kind: "unknown", reason: "could not be read" };
  const mayRunBefore = beforeText !== undefined && workflowMayRunTests(beforeText, beforeScripts);
  const mayRunAfter = afterText !== undefined && workflowMayRunTests(afterText, afterScripts);
  if (!mayRunBefore && !mayRunAfter) return { kind: "no-tests" };

  const before = parseWorkflow(beforeText);
  const after = parseWorkflow(afterText);
  if ((beforeText !== undefined && !before) || (afterText !== undefined && !after)) return { kind: "unknown", reason: "could not be parsed" };
  if (!before && !after) return { kind: "unknown", reason: "could not be parsed" };
  if (before && after) {
    const changedTopLevel = new Set([...Object.keys(before), ...Object.keys(after)]);
    changedTopLevel.delete("jobs");
    changedTopLevel.delete("name");
    if ([...changedTopLevel].some((key) => !sameYamlValue(before[key], after[key]))) {
      return { kind: "unknown", reason: "changes workflow-level configuration" };
    }
  }
  const beforeJobs = before && workflowJobs(before);
  const afterJobs = after && workflowJobs(after);
  if ((before && !beforeJobs) || (after && !afterJobs)) return { kind: "unknown", reason: "has no job mapping" };

  const commands: WorkflowTestJob[] = [];
  for (const job of new Set([...Object.keys(beforeJobs ?? {}), ...Object.keys(afterJobs ?? {})])) {
    const oldJob = beforeJobs?.[job];
    const newJob = afterJobs?.[job];
    if (oldJob !== undefined && newJob !== undefined && sameYamlValue(oldJob, newJob)) continue;
    if (newJob === undefined) {
      const previous = inspectWorkflowJob(oldJob, beforeScripts);
      if (previous.kind === "no-tests") continue;
      return { kind: "unknown", job, reason: previous.kind === "unknown" ? previous.reason : "removes a test job" };
    }
    const next = inspectWorkflowJob(newJob, afterScripts);
    if (next.kind === "unknown") return { kind: "unknown", job, reason: changedJobReason(oldJob, newJob, next) };
    if (oldJob !== undefined) {
      const previous = inspectWorkflowJob(oldJob, beforeScripts);
      if (previous.kind === "unknown") return { kind: "unknown", job, reason: previous.reason };
      if (previous.kind === "test-jobs" && next.kind === "no-tests") return { kind: "unknown", job, reason: "stops a test job from running" };
    }
    // The job's tests may run a Deno this edit changed, which running them here would not show (#616).
    if (next.kind === "test-jobs" && [oldJob, newJob].some(installsDeno)) return { kind: "unknown", job, reason: "installs Deno for a job that runs tests" };
    if (next.kind === "test-jobs") commands.push(...next.commands.map((command) => ({ job, command })));
  }
  return commands.length > 0 ? { kind: "test-jobs", jobs: commands } : { kind: "no-tests" };
}
