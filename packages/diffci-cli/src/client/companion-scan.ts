/**
 * `diffci companion-scan [<path>]` (issue #394): how often a repository's history shipped a dependency change
 * without its lockfile, or a Rails migration without its schema dump, and how quickly the companion followed.
 *
 * It does for the companion checks (#393) what `red-builds` does for in-loop verification: a cheap number from
 * the repository's own history before anyone turns the checks on. It reads a local clone with read-only git
 * (`log`, `show`, `cat-file`, `rev-parse`): no network, no GitHub API, nothing executed.
 *
 * Method:
 * - Every non-merge commit since `--since` is a change from its first parent. Commits that touch a
 *   `package.json`, a `Gemfile` or a Rails migration go through `companionFindings`, the Core rule function
 *   `diffci verify` calls, loaded the same way, so a flagged commit here is what verify would have reported for
 *   that change (the repository's `companions` setting aside: the scan measures every rule). Other commits
 *   cannot trigger any rule and are skipped without reading files. One `git ls-tree` per checked commit answers
 *   the rules' existence questions, and files the commit added have no base to read, which keeps a scan of
 *   thousands of commits to a few git calls each.
 * - Each finding gets identifiers: the dependency or gem names whose declaration changed, or the migration
 *   version. A companion is a commit within `--window-days` that changed the matching lockfile (the Gemfile's
 *   own lock, or a JS lockfile in the manifest's directory or above it) or schema dump AND names one of those
 *   identifiers in its diff. A later lockfile change that names none of them does not count.
 * - Lockfile diffs are read with three lines of context, because the package name usually sits above the
 *   changed version line (`"node_modules/x": {`, `x@^1:`). The name counts on a changed line or on the entry
 *   enclosing one, not on a neighbouring unchanged entry (see `lockfileDiffNames`). A schema dump must add the
 *   migration version; for `schema.rb`, whose header only keeps the newest version, a later dump whose
 *   `define(version:)` is at or past the migration's version also counts.
 * - The nearest companion in time decides: `preceded` when it came before the flagged commit, `confirmed`
 *   (with the delay in days) when after, `none` when there is no match in the window. Equal distance prefers
 *   `preceded`. An earlier commit that changed the same manifest, Gemfile or migration is not a candidate: it
 *   was a complete change of its own (the commit that created the lockfile, say).
 *
 * Author identities are compared in memory and never written: a match records only whether the companion
 * came from the same author.
 */
import { execFileSync } from "node:child_process";

import { loadCompanionEngine, type CompanionEngine, type CompanionFinding } from "./companion-findings.js";

export const COMPANION_SCAN_USAGE = `Usage: diffci companion-scan [<path>] [--since YYYY-MM-DD] [--window-days <n>] [--json]
How often this repository's history changed dependencies without the lockfile, or added a Rails migration
without the schema dump, and how quickly the companion followed. Reads the local clone with read-only git
and runs nothing. <path>: a local clone (default: the current directory). --since: first commit date to
check (default: 365 days ago). --window-days: how far before or after a flagged commit a companion may land
(default 14, max 365). --json: print every finding as JSON instead of the summary.`;

/** git's empty tree: the base of a root commit, where every file is new. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const DAY_SECONDS = 86_400;

/** The JS lockfiles the Core rule knows (Core `repo/lockfiles`). `bun.lockb` is binary: its diff names nothing. */
const JS_LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"]);
const RAILS_MIGRATION = /^((?:.*\/)?)db\/(?:migrate|post_migrate)\/[^/]+\.rb$/;
const SCHEMA_DUMP = /(?:^|\/)db\/(?:schema\.rb|structure\.sql)$/;

export type CompanionRule = "STALE_LOCKFILE (js)" | "STALE_LOCKFILE (ruby)" | "SCHEMA_DUMP_NOT_UPDATED";
export type CompanionOutcome = "preceded" | "confirmed" | "none";

export interface ScannedFinding {
  sha: string;
  /** Committer date of the flagged commit, YYYY-MM-DD (UTC). */
  date: string;
  rule: CompanionRule;
  code: string;
  files: string[];
  /** Dependency or gem names, or migration versions, a companion must name. */
  identifiers: string[];
  outcome: CompanionOutcome;
  companionSha?: string;
  /** Days from the flagged commit to the companion (confirmed), or from the companion to it (preceded). */
  days?: number;
  /** Whether the companion came from the flagged commit's author. Identities themselves are never recorded. */
  sameAuthor?: boolean;
}

export interface RuleSummary {
  rule: CompanionRule;
  flaggedCommits: number;
  findings: number;
  preceded: number;
  confirmed: number;
  none: number;
  /** Median days to the confirming commit, or null with nothing confirmed. */
  medianDaysToFix: number | null;
  sameDayFixes: number;
}

export interface CompanionScanReport {
  head: string;
  since: string;
  windowDays: number;
  commitsScanned: number;
  commitsChecked: number;
  summary: RuleSummary[];
  findings: ScannedFinding[];
}

interface Commit {
  sha: string;
  parent: string;
  time: number;
  author: string;
  paths: string[];
  /** Paths the commit added, which have no text at its parent. */
  added: Set<string>;
}

function git(repoPath: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 512 * 1024 * 1024, windowsHide: true });
}

function gitShowFile(repoPath: string, ref: string, path: string): string | undefined {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  } catch {
    return undefined;
  }
}

/** Non-merge commits on HEAD from `sinceSeconds`, oldest first, with the paths each changes against its first parent. */
function readCommits(repoPath: string, sinceSeconds: number): Commit[] {
  const out = git(repoPath, ["log", "--no-merges", "--no-renames", "--name-status", `--since=${sinceSeconds}`, "--format=%x1e%H%x1f%P%x1f%ct%x1f%ae", "HEAD"]);
  const commits: Commit[] = [];
  for (const record of out.split("\x1e").slice(1)) {
    const [header = "", ...lines] = record.split("\n");
    const [sha, parents, time, author] = header.split("\x1f");
    if (!sha || !time) continue;
    // --name-status lines are `<status>\t<path>`; --no-renames keeps them to one path each.
    const entries = lines.map((line) => line.split("\t")).filter((parts): parts is [string, string] => parts.length === 2 && parts[1] !== "");
    commits.push({
      sha,
      parent: parents?.split(" ").filter(Boolean)[0] ?? EMPTY_TREE,
      time: Number(time),
      author: (author ?? "").toLowerCase(),
      paths: entries.map(([, path]) => path),
      added: new Set(entries.filter(([status]) => status === "A").map(([, path]) => path)),
    });
  }
  // git log lists newest first; a stable sort by commit time keeps that order's reverse for equal times.
  return commits.reverse().map((commit, index) => ({ commit, index })).sort((a, b) => a.commit.time - b.commit.time || a.index - b.index).map(({ commit }) => commit);
}

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const dirOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const isAncestorDir = (ancestor: string, dir: string): boolean => ancestor === "" || dir === ancestor || dir.startsWith(`${ancestor}/`);

/** Whether a commit could trigger a companion rule at all: the rules read only manifests, Gemfiles and migrations. */
function mayNeedCompanion(paths: readonly string[]): boolean {
  return paths.some((path) => {
    const name = baseName(path);
    return (name === "package.json" && !path.split("/").includes("node_modules")) || name === "Gemfile" || RAILS_MIGRATION.test(path);
  });
}

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Dependency names whose declaration in the three install-affecting fields differs between two manifests. */
function changedDependencyNames(base: string | undefined, head: string | undefined): string[] {
  const declared = (text: string | undefined): Map<string, string> => {
    const map = new Map<string, string>();
    const manifest = parseJson(text);
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const group = manifest?.[field];
      if (group === null || typeof group !== "object" || Array.isArray(group)) continue;
      for (const [name, range] of Object.entries(group as Record<string, unknown>)) map.set(`${field}\0${name}`, String(range));
    }
    return map;
  };
  const before = declared(base);
  const after = declared(head);
  const names = new Set<string>();
  for (const key of new Set([...before.keys(), ...after.keys()])) if (before.get(key) !== after.get(key)) names.add(key.slice(key.indexOf("\0") + 1));
  return [...names].sort();
}

/** Gem names whose `gem` lines differ between two Gemfiles (comments and spacing ignored). */
function changedGemNames(base: string | undefined, head: string | undefined): string[] {
  const lines = (text: string | undefined): Map<string, string[]> => {
    const map = new Map<string, string[]>();
    for (const raw of (text ?? "").split(/\r?\n/)) {
      const line = raw.replace(/\s+#.*$/, "").replace(/"/g, "'").replace(/\s+/g, " ").trim();
      const name = /^gem '([^']+)'/.exec(line)?.[1];
      if (name) map.set(name, [...(map.get(name) ?? []), line].sort());
    }
    return map;
  };
  const before = lines(base);
  const after = lines(head);
  const names = new Set<string>();
  for (const name of new Set([...before.keys(), ...after.keys()])) if ((before.get(name) ?? []).join("\n") !== (after.get(name) ?? []).join("\n")) names.add(name);
  return [...names].sort();
}

/** The migration version a file name starts with (`20240102030405_add_x.rb`), or the bare name. */
const migrationVersion = (path: string): string => /^(\d+)_/.exec(baseName(path))?.[1] ?? baseName(path).replace(/\.rb$/, "");

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const indentOf = (line: string): number => /^\s*/.exec(line)![0].length;

/**
 * Whether a lockfile diff names a package on a changed line, or on the entry a changed line belongs to. The
 * second case is the context the issue asks for: `"node_modules/x": {` or `x@^1:` sits unchanged above the
 * changed `version` line. A context line counts only as an enclosing entry: contiguous above the change (no
 * blank line or hunk boundary between), at most three lines up, and less indented than everything below it.
 * The name must stand alone: not part of a longer name and not the tail of a scoped one (`x` is not named by
 * `@scope/x`), but `node_modules/x` and pnpm's `/x@1.0.0` count.
 */
export function lockfileDiffNames(diff: string, name: string): boolean {
  const pattern = new RegExp(`(^|node_modules/|[^A-Za-z0-9_.@/-]/?)${escapeRegExp(name)}(?![A-Za-z0-9_.-])`);
  const lines = diff.split(/\r?\n/).filter((line) => !line.startsWith("+++") && !line.startsWith("---"));
  for (const [index, line] of lines.entries()) {
    if (!/^[+-]/.test(line)) continue;
    if (pattern.test(line.slice(1))) return true;
    let indent = indentOf(line.slice(1));
    for (let above = index - 1; above >= 0 && above >= index - 3; above--) {
      const context = lines[above]!;
      if (!context.startsWith(" ") || context.trim() === "") break;
      if (indentOf(context.slice(1)) >= indent) continue;
      if (pattern.test(context.slice(1))) return true;
      indent = indentOf(context.slice(1));
    }
  }
  return false;
}

/** The +, - and context lines of a unified diff, without the file headers. */
function hunkLines(diff: string): string[] {
  return diff.split(/\r?\n/).filter((line) => /^[ +-]/.test(line) && !line.startsWith("+++") && !line.startsWith("---"));
}

/**
 * Whether a schema dump diff adds a migration version (`2024_01_02_030405` in schema.rb, `'20240102030405'`
 * in structure.sql). With `orLater`, a schema.rb `define(version:)` at or past it also counts.
 */
export function schemaDiffAddsVersion(diff: string, version: string, orLater: boolean): boolean {
  if (!/^\d+$/.test(version)) return false;
  const pattern = new RegExp(`(?<!\\d)${version.split("").join("_?")}(?!\\d)`);
  for (const line of hunkLines(diff).filter((entry) => entry.startsWith("+"))) {
    if (pattern.test(line)) return true;
    const defined = /define\(\s*version:\s*([\d_]+)/.exec(line)?.[1]?.replace(/_/g, "");
    if (orLater && defined && defined.length === version.length && defined >= version) return true;
  }
  return false;
}

function ruleOf(finding: CompanionFinding): CompanionRule {
  if (finding.code === "SCHEMA_DUMP_NOT_UPDATED") return "SCHEMA_DUMP_NOT_UPDATED";
  return finding.files.every((file) => baseName(file) === "Gemfile") ? "STALE_LOCKFILE (ruby)" : "STALE_LOCKFILE (js)";
}

/** Whether a changed path is a companion this finding could be waiting for. */
function companionPath(rule: CompanionRule, files: readonly string[], path: string): boolean {
  if (rule === "STALE_LOCKFILE (ruby)") return files.some((gemfile) => path === `${gemfile}.lock`);
  if (rule === "STALE_LOCKFILE (js)") return JS_LOCKFILES.has(baseName(path)) && files.some((manifest) => isAncestorDir(dirOf(path), dirOf(manifest)));
  if (!SCHEMA_DUMP.test(path)) return false;
  const dumpPrefix = path.replace(/db\/(?:schema\.rb|structure\.sql)$/, "");
  return files.some((migration) => RAILS_MIGRATION.exec(migration)?.[1] === dumpPrefix);
}

const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
const roundDays = (seconds: number): number => Math.round((seconds / DAY_SECONDS) * 100) / 100;
const isoDate = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 10);

export interface CompanionScanOptions {
  repoPath: string;
  /** First committer date to check, YYYY-MM-DD (UTC). */
  since: string;
  windowDays: number;
  /** Replaces the pinned Core engine (tests). */
  engine?: CompanionEngine;
}

/** Scans the history. Throws when the path is not a git repository or the engine lacks the companion rules. */
export async function scanCompanions(options: CompanionScanOptions): Promise<CompanionScanReport> {
  const repoPath = git(options.repoPath, ["rev-parse", "--show-toplevel"]).trim();
  const head = git(repoPath, ["rev-parse", "HEAD"]).trim();
  const engine = options.engine ?? await loadCompanionEngine();
  if (!engine) throw new Error("this DiffCI's Core engine has no companion rules; update @diffci.com/diffci");
  const sinceSeconds = Math.floor(Date.parse(`${options.since}T00:00:00Z`) / 1000);
  const window = options.windowDays * DAY_SECONDS;
  // Companions may land up to a window before the first checked commit, so the walk starts that much earlier.
  const commits = readCommits(repoPath, sinceSeconds - window);
  const diffs = new Map<string, string>();
  const diffOf = (sha: string, path: string): string => {
    const key = `${sha}\0${path}`;
    if (!diffs.has(key)) {
      let text = "";
      try { text = git(repoPath, ["show", "-U3", "--format=", "--no-color", "--no-ext-diff", "--no-renames", sha, "--", path]); } catch { /* unreadable: names nothing */ }
      diffs.set(key, text);
    }
    return diffs.get(key)!;
  };

  const findings: ScannedFinding[] = [];
  let commitsScanned = 0;
  let commitsChecked = 0;
  for (const [position, commit] of commits.entries()) {
    if (commit.time < sinceSeconds) continue;
    commitsScanned++;
    if (!mayNeedCompanion(commit.paths)) continue;
    commitsChecked++;
    const headFiles = new Set(git(repoPath, ["ls-tree", "-r", "--name-only", "-z", commit.sha]).split("\0").filter(Boolean));
    const reads = new Map<string, string | undefined>();
    const read = (ref: string, path: string): string | undefined => {
      const key = `${ref}\0${path}`;
      if (!reads.has(key)) reads.set(key, gitShowFile(repoPath, ref, path));
      return reads.get(key);
    };
    // The rules read the base only for changed paths; an added one did not exist there.
    const readBase = (path: string): string | undefined => (commit.added.has(path) || commit.parent === EMPTY_TREE ? undefined : read(commit.parent, path));
    const readHead = (path: string): string | undefined => (headFiles.has(path) ? read(commit.sha, path) : undefined);
    const found = engine.companionFindings({ changedPaths: commit.paths, readBase, readHead, exists: (path) => headFiles.has(path) });
    for (const finding of found) {
      const rule = ruleOf(finding);
      const identifiers = rule === "SCHEMA_DUMP_NOT_UPDATED"
        ? [...new Set(finding.files.map(migrationVersion))].sort()
        : [...new Set(finding.files.flatMap((file) => (rule === "STALE_LOCKFILE (ruby)" ? changedGemNames : changedDependencyNames)(readBase(file), readHead(file))))].sort();
      const names = (candidate: Commit, path: string, later: boolean): boolean => {
        const diff = diffOf(candidate.sha, path);
        return rule === "SCHEMA_DUMP_NOT_UPDATED"
          ? identifiers.some((version) => schemaDiffAddsVersion(diff, version, later))
          : identifiers.some((name) => lockfileDiffNames(diff, name));
      };
      // An earlier commit that changed one of these manifests (or migrations) too was a complete change of its
      // own, such as the commit that created the lockfile, not a companion committed ahead of this one.
      const matches = (candidate: Commit, later: boolean): boolean =>
        (later || !candidate.paths.some((path) => finding.files.includes(path))) &&
        candidate.paths.some((path) => companionPath(rule, finding.files, path) && names(candidate, path, later));
      // Every commit within the window on either side, nearest first; equal distance puts the earlier one first.
      const candidates: { commit: Commit; later: boolean; distance: number }[] = [];
      for (let back = position - 1; back >= 0 && commit.time - commits[back]!.time <= window; back--) candidates.push({ commit: commits[back]!, later: false, distance: commit.time - commits[back]!.time });
      for (let ahead = position + 1; ahead < commits.length && commits[ahead]!.time - commit.time <= window; ahead++) candidates.push({ commit: commits[ahead]!, later: true, distance: commits[ahead]!.time - commit.time });
      candidates.sort((a, b) => a.distance - b.distance || Number(a.later) - Number(b.later));
      const match = candidates.find((candidate) => matches(candidate.commit, candidate.later));
      findings.push({
        sha: commit.sha,
        date: isoDate(commit.time),
        rule,
        code: finding.code,
        files: finding.files,
        identifiers,
        outcome: match ? (match.later ? "confirmed" : "preceded") : "none",
        ...(match ? { companionSha: match.commit.sha, days: roundDays(Math.abs(match.commit.time - commit.time)), sameAuthor: match.commit.author === commit.author } : {}),
      });
    }
  }

  const rules: CompanionRule[] = ["STALE_LOCKFILE (js)", "STALE_LOCKFILE (ruby)", "SCHEMA_DUMP_NOT_UPDATED"];
  const summary = rules.map((rule): RuleSummary => {
    const own = findings.filter((finding) => finding.rule === rule);
    const fixes = own.filter((finding) => finding.outcome === "confirmed").map((finding) => finding.days!);
    return {
      rule,
      flaggedCommits: new Set(own.map((finding) => finding.sha)).size,
      findings: own.length,
      preceded: own.filter((finding) => finding.outcome === "preceded").length,
      confirmed: fixes.length,
      none: own.filter((finding) => finding.outcome === "none").length,
      medianDaysToFix: median(fixes),
      sameDayFixes: fixes.filter((days) => days < 1).length,
    };
  });
  return { head, since: options.since, windowDays: options.windowDays, commitsScanned, commitsChecked, summary, findings };
}

/** The human summary: one row per rule, then up to 30 findings. */
export function formatCompanionScan(report: CompanionScanReport): string {
  const lines = [
    `DiffCI companion-scan: ${report.commitsScanned} non-merge commits since ${report.since} on ${report.head.slice(0, 12)}, ${report.commitsChecked} touching a manifest, Gemfile or migration; companion window ${report.windowDays} days`,
    "",
  ];
  const header = ["rule", "flagged commits", "findings", "preceded", "confirmed", "none", "median days to fix", "fixed same day"];
  const rows = report.summary.map((row) => [row.rule, row.flaggedCommits, row.findings, row.preceded, row.confirmed, row.none, row.medianDaysToFix ?? "-", row.sameDayFixes].map(String));
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column]!.length)));
  for (const row of [header, ...rows]) lines.push(row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join("  "));
  if (!report.findings.length) {
    lines.push("", "No commit in the window changed dependencies without its lockfile or added a migration without its schema dump.");
    return lines.join("\n");
  }
  lines.push("");
  for (const finding of report.findings.slice(0, 30)) {
    const shown = finding.identifiers.slice(0, 5).join(", ") + (finding.identifiers.length > 5 ? ` (+${finding.identifiers.length - 5} more)` : "");
    const outcome = finding.outcome === "none"
      ? "no companion in the window"
      : `${finding.outcome} by ${finding.companionSha!.slice(0, 12)}, ${finding.days} days ${finding.outcome === "confirmed" ? "later" : "earlier"}${finding.sameAuthor ? ", same author" : ", another author"}`;
    lines.push(`  ${finding.sha.slice(0, 12)} ${finding.date} ${finding.rule}: ${finding.files.join(", ")} (${shown}): ${outcome}`);
  }
  if (report.findings.length > 30) lines.push(`  ... ${report.findings.length - 30} more; --json lists every finding`);
  lines.push("", "preceded: an earlier commit in the window added the companion; confirmed: a later one did; none: no companion naming the same packages or migration version.");
  return lines.join("\n");
}

/** Entry point for `diffci companion-scan`. Returns the exit code: 0 on a report, 2 on bad input or errors. */
export async function runCompanionScanCommand(args: string[], deps: { engine?: CompanionEngine; now?: () => number } = {}): Promise<number> {
  let path: string | undefined;
  let json = false;
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") { console.log(COMPANION_SCAN_USAGE); return 0; }
    if (arg === "--json") { json = true; continue; }
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (!["since", "window-days"].includes(name)) { console.error(`Unsupported companion-scan argument: --${name}\n\n${COMPANION_SCAN_USAGE}`); return 2; }
      const value = inline ?? args[++i];
      if (value === undefined) { console.error(`--${name} needs a value`); return 2; }
      flags[name] = value;
    } else if (path === undefined) path = arg;
    else { console.error(`Unexpected argument: ${arg}\n\n${COMPANION_SCAN_USAGE}`); return 2; }
  }
  const since = flags.since ?? isoDate(Math.floor((deps.now ?? Date.now)() / 1000) - 365 * DAY_SECONDS);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(Date.parse(`${since}T00:00:00Z`))) { console.error("--since must be a date as YYYY-MM-DD"); return 2; }
  const windowDays = flags["window-days"] === undefined ? 14 : Number(flags["window-days"]);
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 365) { console.error("--window-days must be a whole number from 1 to 365"); return 2; }
  try {
    const report = await scanCompanions({ repoPath: path ?? process.cwd(), since, windowDays, engine: deps.engine });
    console.log(json ? JSON.stringify(report, null, 2) : formatCompanionScan(report));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? (error as Error & { stderr?: unknown }).stderr?.toString().trim() || error.message : String(error);
    console.error(`DiffCI companion-scan failed: ${message}`);
    return 2;
  }
}
