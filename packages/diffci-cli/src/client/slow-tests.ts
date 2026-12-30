import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { outcomeLogPath } from "./outcome-log.js";
import { traceNodeTestFiles } from "./selected-coverage.js";
import { mergeTestFileResults, type TestFileResult } from "./test-results.js";
import { measureCommand, type CommandMeasurement } from "./verify-savings.js";

/**
 * Why a repository's tests are slow: the programs they start (2026-12-30).
 *
 * WHY. On DiffCI Core, starting git took 60-85% of the slowest test files' time, and several of them carried
 * their own copy of a setup helper that already existed. Per-file durations name a slow file but not the cause,
 * so every repository had to find this by hand.
 *
 * WHAT. `diffci slow-tests` runs the full test command once with node:child_process timed in every Node process,
 * and reports, per test file, how much of its time went to starting programs, which ones, and from which file.
 * A program started from several files is setup worth sharing. It suggests; it edits nothing.
 *
 * It is a separate command, not part of `verify`: a receipt has to come from an unpatched run. Only the program
 * and its subcommand are recorded (`git commit`), never other arguments, which can hold secrets. Everything
 * stays on the machine.
 */

export const SLOW_TESTS_SCHEMA = "diffci.slow-tests.v1" as const;

// The stack says which test started the program: the outermost test file on it, async callers included. That
// works in any runner; node:test also names its file in argv. A program that a node:test file starts inherits
// NODE_TEST_CONTEXT, so the test's process marks its environment and a marked process records nothing: its
// time is already inside the call that started it. Everything the wrapper uses is captured before tests can
// mock fs or the clock.
const PROBE = `"use strict";
(() => {
  const log = process.env.DIFFCI_SPAWN_LOG;
  if (!log || process.env.DIFFCI_SPAWN_NESTED === log) return;
  const fs = require("node:fs");
  const cp = require("node:child_process");
  const { promisify } = require("node:util");
  const { basename } = require("node:path");
  const { threadId, isMainThread } = require("node:worker_threads");
  const test = process.env.NODE_TEST_CONTEXT ? process.argv[1] : undefined;
  if (test && isMainThread) process.env.DIFFCI_SPAWN_NESTED = log;
  const now = performance.now.bind(performance);
  const { writeSync } = fs;
  let fd;
  try { fd = fs.openSync(log, "a"); } catch { return; }
  const VERBS = new Set(["git", "npm", "npx", "pnpm", "yarn", "bun", "bunx", "deno", "docker", "cargo", "go", "gh", "uv", "kubectl"]);
  const SCRIPTS = new Set(["node", "python", "python3", "tsx", "ruby"]);
  const label = (name, args) => {
    let words = Array.isArray(args[1]) ? [String(args[0]), ...args[1].map(String)] : [String(args[0])];
    const options = Array.isArray(args[1]) ? args[2] : args[1];
    if (/^exec(Sync)?$/.test(name) || (words.length === 1 && options && options.shell)) {
      words = (words[0].match(/"[^"]*"|'[^']*'|\\S+/g) || []).map((word) => word.replace(/^["']|["']$/g, ""));
      while (/^\\w+=/.test(words[0] || "")) words.shift();
    }
    if (name === "fork") words.unshift("node");
    const program = basename(String(words.shift() || "").replace(/\\\\/g, "/")).replace(/\\.(exe|cmd|bat)$/i, "") || "unknown";
    if (VERBS.has(program)) {
      while (words.length && words[0].startsWith("-")) if (/^(-C|-c|--git-dir|--work-tree|--prefix)$/.test(words.shift())) words.shift();
      return /^[a-z][a-z0-9:-]{0,30}$/.test(words[0] || "") ? program + " " + words[0] : program;
    }
    if (SCRIPTS.has(program)) {
      const script = words.find((word) => /^[^\\s=]+\\.([cm]?[jt]sx?|py|rb)$/.test(word) && !word.startsWith("-"));
      return script ? program + " " + basename(script.replace(/\\\\/g, "/")) : program;
    }
    return program;
  };
  const callers = () => {
    const { stackTraceLimit, prepareStackTrace } = Error;
    try {
      Error.stackTraceLimit = 100;
      Error.prepareStackTrace = (_, sites) => sites.map((site) => site.getFileName());
      const files = new Error().stack;
      return Array.isArray(files) ? files.filter((file, index) => file && !file.startsWith("node:") && !/[\\\\/]node_modules[\\\\/]/.test(file) && files.indexOf(file) === index && file !== __filename) : [];
    } finally {
      Error.stackTraceLimit = stackTraceLimit;
      Error.prepareStackTrace = prepareStackTrace;
    }
  };
  let depth = 0;
  const timed = (name, original) => {
    const wrapper = function (...args) {
      // exec calls execFile through the module, so only the outer call counts.
      if (depth > 0) return Reflect.apply(original, this, args);
      let entry;
      try { entry = { scope: process.pid + ":" + threadId, test, files: callers(), command: label(name, args) }; } catch {}
      const start = now();
      const done = () => {
        if (!entry) return;
        const record = entry;
        entry = undefined;
        try { writeSync(fd, JSON.stringify({ ...record, start, end: now() }) + "\\n"); } catch {}
      };
      let result;
      depth += 1;
      try { result = Reflect.apply(original, this, args); }
      catch (error) { done(); throw error; }
      finally { depth -= 1; }
      const child = result && (result.child || result);
      if (!name.endsWith("Sync") && child && typeof child.once === "function") child.once("close", done);
      else done();
      return result;
    };
    // The same name, length and promisify behaviour as the original (exec and execFile define their own).
    const properties = Object.getOwnPropertyDescriptors(original);
    delete properties.prototype;
    const custom = properties[promisify.custom];
    if (custom && typeof custom.value === "function") custom.value = timed(name, custom.value);
    return Object.defineProperties(wrapper, properties);
  };
  for (const name of ["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"]) cp[name] = timed(name, cp[name]);
  require("node:module").syncBuiltinESMExports();
})();
`;

/** One program a test started, as the probe writes it. */
export interface SpawnRecord {
  /** Process and thread: start and end are only comparable within one. */
  scope: string;
  /** The test file, where the runner gives each its own process (node:test). */
  test?: string;
  /** Files on the call stack outside node_modules, innermost first. */
  files: string[];
  /** Program and subcommand, such as `git commit`. */
  command: string;
  start: number;
  end: number;
}

export interface CommandTotal { command: string; count: number; ms: number }

export interface SlowTestFile {
  file: string;
  /** The runner's own duration for the file, where it printed one. */
  ms?: number;
  processes: number;
  /** Time during which at least one started program was running. */
  process_ms: number;
  commands: CommandTotal[];
}

export interface SlowTestsReport {
  schema: typeof SLOW_TESTS_SCHEMA;
  produced_at: string;
  command: string;
  exit_code: number | null;
  wall_ms: number;
  /** Test files that started a program or have a known duration, slowest first. */
  files: SlowTestFile[];
  processes: number;
  process_ms: number;
  /** Share of the timed files' durations spent in started programs; absent when no duration is known. */
  process_share?: number;
  /** Programs by total time, with the files that start them and how many test files that is for. */
  commands: Array<CommandTotal & { started_from: string[]; tests: number }>;
  suggestions: string[];
}

export interface SlowTestsRun { report?: SlowTestsReport; path?: string; execution: CommandMeasurement; error?: string }

/** Vitest 4.1 and later prints no passing file, so no duration, when it detects a coding agent (std-env reads
 * these, an empty value as unset). This run needs every file's duration. */
const SHOW_ALL_FILES = Object.fromEntries(["AI_AGENT", "CLAUDECODE", "CLAUDE_CODE", "REPL_ID", "GEMINI_CLI", "CODEX_SANDBOX", "CODEX_THREAD_ID", "OPENCODE",
  "AUGMENT_AGENT", "GOOSE_PROVIDER", "JUNIE_DATA", "JUNIE_SHIM_PATH", "COPILOT_AGENT", "COPILOT_CLI", "CURSOR_AGENT"].map((name) => [name, ""]));

const TEST_NAME = /(^|\/)__tests__\/|[._-](test|spec)\.[cm]?[jt]sx?$/;

export function runSlowTests(repoPath: string, command: string, options: { timeoutMs: number; nodeOptions?: string }): SlowTestsRun {
  const dir = mkdtempSync(join(tmpdir(), "diffci-slow-tests-"));
  const probe = join(dir, "probe.cjs");
  const log = join(dir, "spawns.jsonl");
  writeFileSync(probe, PROBE);
  const nodeOptions = options.nodeOptions ?? process.env.NODE_OPTIONS;
  const required = `--require "${probe.split(sep).join("/")}"`;
  const trace = traceNodeTestFiles(repoPath, nodeOptions?.trim() ? `${nodeOptions} ${required}` : required);
  try {
    const execution = measureCommand(command, { cwd: repoPath, timeoutMs: options.timeoutMs, tailBytes: 4000, env: { ...SHOW_ALL_FILES, ...trace.env, DIFFCI_SPAWN_LOG: log } });
    let records: SpawnRecord[] = [];
    try { records = readFileSync(log, "utf8").split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line) as SpawnRecord]; } catch { return []; } }); } catch {}
    const results = mergeTestFileResults(execution.testResults, trace.results());
    const located = locate(repoPath, records);
    const report = analyzeSpawns(located, results, { command, exit_code: execution.exitCode, wall_ms: execution.wallMs });
    if (report.files.length === 0) {
      return { execution, error: "no test file was timed; slow-tests reads node:test, Vitest and Jest runs" };
    }
    const path = slowTestsPath(repoPath);
    if (path) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(report)}\n`, "utf8");
    }
    return { report, ...(path ? { path } : {}), execution };
  } finally {
    trace.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Rewrites the records' files as repository-relative paths, dropping files outside the repository. */
function locate(repoPath: string, records: readonly SpawnRecord[]): SpawnRecord[] {
  const real = (path: string) => { try { return realpathSync.native(path); } catch { return path; } };
  const root = real(repoPath);
  const known = new Map<string, string | undefined>();
  const inRepo = (file: string): string | undefined => {
    if (known.has(file)) return known.get(file);
    let absolute = file;
    try { if (file.startsWith("file:")) absolute = fileURLToPath(file.replace(/[?#].*$/, "")); } catch {}
    const path = isAbsolute(absolute) ? relative(root, real(absolute)).split(sep).join("/") : "";
    const found = !path || path.startsWith("..") || isAbsolute(path) ? undefined : path;
    known.set(file, found);
    return found;
  };
  return records.map(({ test, files, ...record }) => {
    const own = test === undefined ? undefined : inRepo(test);
    return { ...record, ...(own ? { test: own } : {}), files: files.flatMap((file) => inRepo(file) ?? []) };
  });
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

/** Total length of the union of intervals, so programs running in parallel are not counted twice. */
function unionMs(records: readonly SpawnRecord[]): number {
  let total = 0;
  const scopes = groupBy(records, (record) => record.scope);
  for (const group of scopes.values()) {
    let end = -Infinity;
    for (const record of [...group].sort((a, b) => a.start - b.start)) {
      total += Math.max(0, record.end - Math.max(end, record.start));
      end = Math.max(end, record.end);
    }
  }
  return total;
}

function commandTotals(records: readonly SpawnRecord[]): CommandTotal[] {
  return [...groupBy(records, (record) => record.command)]
    .map(([command, group]) => ({ command, count: group.length, ms: Math.round(group.reduce((sum, { start, end }) => sum + end - start, 0)) }))
    .sort((a, b) => b.ms - a.ms || a.command.localeCompare(b.command));
}

/** Builds the report from repository-relative records. A record no test file is on the stack of is left out:
 * it is the runner's or a script's own process. */
export function analyzeSpawns(records: readonly SpawnRecord[], results: readonly TestFileResult[], run: Pick<SlowTestsReport, "command" | "exit_code" | "wall_ms">): SlowTestsReport {
  // A runner names files relative to its own root, which in a monorepo is a package.
  const resultFor = (path: string) => results.find(({ file }) => {
    const name = file.replace(/\\/g, "/").replace(/^\.\//, "");
    return path === name || path.endsWith(`/${name}`);
  });
  const testOf = (record: SpawnRecord) => record.test ?? [...record.files].reverse().find((file) => TEST_NAME.test(file) || resultFor(file) !== undefined);
  const owned = records.flatMap((record) => { const test = testOf(record); return test ? [{ ...record, test }] : []; });
  const files: SlowTestFile[] = [...groupBy(owned, (record) => record.test)].map(([file, group]) => {
    const ms = resultFor(file)?.ms;
    return { file, ...(ms !== undefined ? { ms } : {}), processes: group.length, process_ms: Math.round(unionMs(group)), commands: commandTotals(group) };
  });
  const matched = new Set(files.map(({ file }) => resultFor(file)));
  for (const result of results) {
    if (result.ms !== undefined && !matched.has(result)) files.push({ file: result.file, ms: result.ms, processes: 0, process_ms: 0, commands: [] });
  }
  files.sort((a, b) => (b.ms ?? b.process_ms) - (a.ms ?? a.process_ms) || a.file.localeCompare(b.file));
  const timed = files.filter((file) => file.ms !== undefined);
  const testMs = timed.reduce((sum, { ms }) => sum + ms!, 0);
  const commands = commandTotals(owned).map((total) => {
    const group = owned.filter((record) => record.command === total.command);
    return { ...total, started_from: [...new Set(group.map((record) => record.files[0] ?? record.test))].sort(), tests: new Set(group.map((record) => record.test)).size };
  });
  const report: SlowTestsReport = {
    schema: SLOW_TESTS_SCHEMA,
    produced_at: new Date().toISOString(),
    ...run,
    files,
    processes: owned.length,
    process_ms: files.reduce((sum, file) => sum + file.process_ms, 0),
    ...(testMs > 0 ? { process_share: timed.reduce((sum, file) => sum + Math.min(file.process_ms, file.ms!), 0) / testMs } : {}),
    commands,
    suggestions: [],
  };
  report.suggestions = suggestions(report, owned);
  return report;
}

const MIN_SHARED_FILES = 3;
const MANY_PER_TEST_FILE = 5;
const TEST_DIRECTORY = /(^|\/)(tests?|__tests__|specs?|e2e|fixtures|test-?(utils|helpers))\//i;
const GIT_WRITES = new Set(["git init", "git add", "git commit"]);

/**
 * What to change, from the setup the tests and their helpers start themselves. Programs the code under test
 * starts are the behaviour being tested: they get one line saying so, never advice to share them.
 */
function suggestions(report: SlowTestsReport, owned: ReadonlyArray<SpawnRecord & { test: string }>): string[] {
  // Programs are a small part of the run: the tests' own code is what is slow.
  if (report.process_ms < 1000 || (report.process_share ?? 1) < 0.2) return [];
  const tests = new Set(owned.map(({ test }) => test));
  const from = (record: SpawnRecord & { test: string }) => record.files[0] ?? record.test;
  const isTestSide = (file: string) => tests.has(file) || TEST_NAME.test(file) || TEST_DIRECTORY.test(file);
  const setup = owned.filter((record) => isTestSide(from(record)));
  const product = owned.filter((record) => !isTestSide(from(record)));
  const lines: string[] = [];
  const total = commandTotals(owned).reduce((sum, { ms }) => sum + ms, 0);
  const worth = commandTotals(setup).filter(({ ms }) => ms >= total * 0.05).map((command) => {
    const group = setup.filter((record) => record.command === command.command);
    return { ...command, tests: new Set(group.map(({ test }) => test)).size, started_from: [...new Set(group.map(from))].sort() };
  });
  // One line per set of files, so `git init`, `git add` and `git commit` from the same copies read as one finding.
  for (const group of groupBy(worth.filter(({ started_from }) => started_from.length >= MIN_SHARED_FILES), ({ started_from }) => started_from.join("\0")).values()) {
    const files = group[0]!.started_from;
    const helper = files.find((file) => !tests.has(file) && !TEST_NAME.test(file));
    lines.push(`${group.map(({ command }) => command).join(", ")}: started from ${files.length} different files (${list(files)}). ` +
      (helper ? `If these set up the same thing, use one helper; ${helper} already starts it.` : "If these set up the same thing, move it into one shared helper."));
  }
  const many = worth.filter(({ count, tests: users }) => count >= users * MANY_PER_TEST_FILE);
  const writes = many.filter(({ command }) => GIT_WRITES.has(command));
  const times = (group: typeof many) => group.map(({ command, count, ms }) => `${command} x${count} (${seconds(ms)})`).join(", ");
  if (writes.length) lines.push(`${times(writes)}: reuse one repository between cases that only read it, or write its commits in one process with git fast-import.`);
  const config = many.filter(({ command }) => command === "git config");
  if (config.length) lines.push(`${times(config)}: write the settings into .git/config once instead of starting git for each.`);
  const others = many.filter((command) => !writes.includes(command) && !config.includes(command));
  if (others.length) lines.push(`${times(others)}: start it once and share the result between cases that only read it.`);
  const productMs = product.reduce((sum, { start, end }) => sum + end - start, 0);
  if (productMs >= total * 0.2) {
    const files = commandTotals(product.map((record) => ({ ...record, command: from(record) }))).map(({ command }) => command);
    lines.push(`${percent(productMs / total)} of program time is started by the code under test (${list(files)}), not by setup. Fewer runs of it per case, or fewer programs in it, would cut that part.`);
  }
  return lines;
}

const list = (files: readonly string[]) => `${files.slice(0, 4).join(", ")}${files.length > 4 ? `, ${files.length - 4} more` : ""}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const percent = (share: number) => `${Math.round(share * 100)}%`;

export function formatSlowTests(run: SlowTestsRun): string {
  const { report } = run;
  if (!report) return `diffci slow-tests: ${run.error ?? "no report"}`;
  const lines = [`DiffCI slow tests: ${report.files.length} test file(s), ${seconds(report.wall_ms)}`];
  if (report.exit_code !== 0) lines.push(`  the test command exited ${String(report.exit_code)}; times are from that run`);
  lines.push(report.processes === 0 ? "  the tests started no programs from Node, so their time is in their own code"
    : `  programs the tests started: ${report.processes}, ${seconds(report.process_ms)}${report.process_share !== undefined ? ` (${percent(report.process_share)} of test file time)` : ""}`);
  lines.push("  slowest files:");
  for (const file of report.files.slice(0, 10)) {
    const top = file.commands.slice(0, 3).map(({ command, count }) => `${command} x${count}`).join(", ");
    lines.push(`    ${file.ms === undefined ? "time not shown" : seconds(file.ms)}  ${file.file}${file.processes ? `  ${seconds(file.process_ms)}${file.ms ? ` (${percent(Math.min(1, file.process_ms / file.ms))})` : ""} in ${file.processes} program(s): ${top}` : ""}`);
  }
  if (report.commands.length) {
    lines.push("  programs by time:");
    for (const { command, count, ms, tests } of report.commands.slice(0, 6)) lines.push(`    ${seconds(ms)}  ${command} x${count}, ${tests} test file(s)`);
  }
  if (report.suggestions.length) lines.push("  worth changing:", ...report.suggestions.map((line) => `    - ${line}`));
  if (run.path) lines.push(`  written to ${run.path} (inside .git, never committed or sent)`);
  return lines.join("\n");
}

/** `<git common dir>/diffci/slow-tests.json`, or undefined outside a Git repository. */
export function slowTestsPath(repoPath: string): string | undefined {
  const outcomes = outcomeLogPath(repoPath);
  return outcomes ? join(dirname(outcomes), "slow-tests.json") : undefined;
}

const HINT_MIN_MS = 60_000;
const HINT_QUIET_MS = 30 * 24 * 60 * 60 * 1000;

/** One line after a slow `verify`, naming the command that says why. Silent for 30 days after a report. */
export function slowTestsHint(execution: { wallMs: number; testResults?: readonly TestFileResult[] } | undefined, reportPath: string | undefined, now = Date.now()): string | undefined {
  if (!execution || execution.wallMs < HINT_MIN_MS) return undefined;
  const timed = (execution.testResults ?? []).filter((result) => result.ms !== undefined && /\.[cm]?[jt]sx?$/.test(result.file)).sort((a, b) => b.ms! - a.ms!);
  if (timed.length === 0) return undefined;
  try { if (reportPath && now - statSync(reportPath).mtimeMs < HINT_QUIET_MS) return undefined; } catch {}
  return `diffci: tests took ${seconds(execution.wallMs)}; slowest: ${timed.slice(0, 3).map(({ file, ms }) => `${file} ${seconds(ms!)}`).join(", ")}. ` +
    "To see why, run: npx @diffci.com/diffci slow-tests (runs the full test command once)";
}
