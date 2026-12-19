// SPDX-License-Identifier: MIT
/**
 * E2E selection from an existing coverage map (#359, observe-only prototype, 2026-12-19).
 *
 * WHY. End-to-end specs (Playwright, Cypress) drive a running app over HTTP or a browser, so the import
 * graph cannot connect a source change to the specs that exercise it. Some repositories already measure
 * that connection: a nightly E2E run with V8 coverage records which source files each spec executed. This
 * module READS such a map; building one is out of scope (docs/design/e2e-coverage-map.md has a recipe).
 *
 * WHAT. Parse and validate a versioned map, check it is fresh enough for this change (measured on an
 * ancestor of the base, within N commits and N days), and compute which specs the map plus DiffCI's static
 * selection would run. Every doubt is a full E2E run: a missing, malformed or stale map, a changed file the
 * map never saw, or a static selection that could not decide.
 *
 * OBSERVE ONLY. Nothing here changes what runs. The result is reported beside the plan so a trial can
 * record what would have been selected and, after a full E2E run, whether a skipped spec failed
 * (`skippedSpecFailures`).
 *
 * The functions down to `formatE2eCoverageMapExplain` are pure. The two at the end are the IO edges: one
 * reads the configuration and map file, one answers ancestry questions with git.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const E2E_COVERAGE_MAP_SCHEMA = "diffci.e2e-coverage-map.v1" as const;
/** A nightly map plus a weekend: older than this, code on the base may have moved specs the map cannot see. */
export const DEFAULT_MAX_AGE_DAYS = 3;
export const DEFAULT_MAX_AGE_COMMITS = 50;

/** One spec that executed a source file, optionally with the 1-based inclusive line ranges it executed. */
export interface E2eSpecCoverage {
  spec: string;
  lines?: Array<[number, number]>;
}

export interface E2eCoverageMap {
  schema: typeof E2E_COVERAGE_MAP_SCHEMA;
  /** Full commit sha of the tree the E2E run measured. */
  measuredAt: string;
  producer: { tool: string; version?: string; command?: string };
  /** Every spec the measuring run executed: the E2E universe the map speaks for. */
  specs: string[];
  /**
   * Every source file the measuring run instrumented, mapped to the specs that executed it. A file with an
   * empty list was seen and executed by no spec; a file absent from the map was never seen.
   */
  files: Record<string, E2eSpecCoverage[]>;
}

export type E2eCoverageMapParse = { ok: true; map: E2eCoverageMap } | { ok: false; reason: string };

export interface E2eCoverageMapLimits {
  maxAgeCommits: number;
  maxAgeDays: number;
}

/** Answers about git history. `undefined` means git could not say (a missing object): that is stale. */
export interface AncestryProbe {
  isAncestor(ancestor: string, descendant: string): boolean | undefined;
  commitsBetween(ancestor: string, descendant: string): number | undefined;
  /** Committer time in seconds since the epoch. */
  commitTime(sha: string): number | undefined;
}

/** What DiffCI's static selection says about the E2E specs; `decided: false` forces a full run. */
export type StaticE2eSelection = { decided: true; specs: string[] } | { decided: false; reason: string };

export interface E2eChangedFile {
  path: string;
  changeType: string;
  oldPath?: string;
}

export interface E2eCoverageMapSelection {
  decision: "map" | "full";
  /** Why the decision is full; empty when it is "map". */
  reasons: string[];
  /** The specs to run when the decision is "map": the union of `fromMap` and `fromStatic`. Empty when full. */
  selectedSpecs: string[];
  /** Specs the map contributed, each with the changed files that selected it. */
  fromMap: Array<{ spec: string; changedFiles: string[] }>;
  /** Specs the static selection contributed. */
  fromStatic: string[];
  /** Changed files the map never saw. Any entry makes the decision full. */
  uncoveredFiles: string[];
  /** Specs of the map's universe not selected; the ones to watch in the next full E2E run. Empty when full. */
  skippedSpecs: string[];
  measuredAt?: string;
  producer?: E2eCoverageMap["producer"];
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Repository-relative, forward slashes, no `.`/`..` segments. Undefined when the value is not such a path. */
function repositoryPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const path = value.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!path || path.startsWith("/") || /^[a-zA-Z]:/.test(path)) return undefined;
  if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return path;
}

function lineRanges(value: unknown): Array<[number, number]> | undefined {
  if (!Array.isArray(value)) return undefined;
  const ranges: Array<[number, number]> = [];
  for (const range of value) {
    if (!Array.isArray(range) || range.length !== 2) return undefined;
    const [start, end] = range as unknown[];
    if (!Number.isInteger(start) || !Number.isInteger(end) || (start as number) < 1 || (end as number) < (start as number)) return undefined;
    ranges.push([start as number, end as number]);
  }
  return ranges;
}

/** Parse and validate a map. Any deviation from the v1 schema is a refusal with the first reason found. */
export function parseE2eCoverageMap(text: string): E2eCoverageMapParse {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (error) { return { ok: false, reason: `the map is not JSON: ${(error as Error).message.split("\n")[0]}` }; }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, reason: "the map is not a JSON object" };
  const record = raw as Record<string, unknown>;
  if (record.schema !== E2E_COVERAGE_MAP_SCHEMA) return { ok: false, reason: `unsupported map schema ${JSON.stringify(record.schema)}; expected ${E2E_COVERAGE_MAP_SCHEMA}` };
  if (typeof record.measuredAt !== "string" || !SHA.test(record.measuredAt)) return { ok: false, reason: "measuredAt must be a full lowercase commit sha" };
  const producer = record.producer as Record<string, unknown> | undefined;
  if (typeof producer !== "object" || producer === null || typeof producer.tool !== "string" || !producer.tool.trim()) return { ok: false, reason: "producer.tool must name the tool that measured the map" };
  for (const key of ["version", "command"] as const) {
    if (producer[key] !== undefined && typeof producer[key] !== "string") return { ok: false, reason: `producer.${key} must be a string` };
  }
  if (!Array.isArray(record.specs) || record.specs.length === 0) return { ok: false, reason: "specs must list the specs the measuring run executed" };
  const specs: string[] = [];
  for (const entry of record.specs) {
    const spec = repositoryPath(entry);
    if (!spec) return { ok: false, reason: `specs has an entry that is not a repository-relative path: ${JSON.stringify(entry)}` };
    if (specs.includes(spec)) return { ok: false, reason: `specs lists ${spec} twice` };
    specs.push(spec);
  }
  const universe = new Set(specs);
  if (typeof record.files !== "object" || record.files === null || Array.isArray(record.files)) return { ok: false, reason: "files must map each instrumented source file to its specs" };
  const files: Record<string, E2eSpecCoverage[]> = {};
  for (const [key, value] of Object.entries(record.files as Record<string, unknown>)) {
    const file = repositoryPath(key);
    if (!file) return { ok: false, reason: `files has a key that is not a repository-relative path: ${JSON.stringify(key)}` };
    if (files[file]) return { ok: false, reason: `files names ${file} twice` };
    if (!Array.isArray(value)) return { ok: false, reason: `files["${file}"] must be a list of specs` };
    const entries: E2eSpecCoverage[] = [];
    for (const item of value) {
      const object = typeof item === "object" && item !== null ? item as Record<string, unknown> : undefined;
      const spec = repositoryPath(object ? object.spec : item);
      if (!spec) return { ok: false, reason: `files["${file}"] has an entry that is not a spec path` };
      if (!universe.has(spec)) return { ok: false, reason: `files["${file}"] names ${spec}, which is not in specs` };
      if (object?.lines !== undefined) {
        const lines = lineRanges(object.lines);
        if (!lines) return { ok: false, reason: `files["${file}"] has invalid line ranges for ${spec}; expected [[start, end], ...] with 1 <= start <= end` };
        entries.push({ spec, lines });
      } else {
        entries.push({ spec });
      }
    }
    files[file] = entries;
  }
  return {
    ok: true,
    map: {
      schema: E2E_COVERAGE_MAP_SCHEMA,
      measuredAt: record.measuredAt,
      producer: { tool: producer.tool, ...(typeof producer.version === "string" ? { version: producer.version } : {}), ...(typeof producer.command === "string" ? { command: producer.command } : {}) },
      specs,
      files,
    },
  };
}

/** Reasons the map is too old or not on this change's history; empty when it may be used. */
export function e2eCoverageMapStaleness(map: E2eCoverageMap, baseSha: string, probe: AncestryProbe, limits: E2eCoverageMapLimits): string[] {
  const short = map.measuredAt.slice(0, 12);
  const ancestor = probe.isAncestor(map.measuredAt, baseSha);
  if (ancestor === undefined) return [`the map's commit ${short} is not in this clone's history`];
  if (!ancestor) return [`the map was measured at ${short}, which is not an ancestor of the base ${baseSha.slice(0, 12)}`];
  const reasons: string[] = [];
  const commits = probe.commitsBetween(map.measuredAt, baseSha);
  if (commits === undefined) reasons.push(`could not count the commits between the map's commit ${short} and the base`);
  else if (commits > limits.maxAgeCommits) reasons.push(`the map is ${commits} commits behind the base (limit ${limits.maxAgeCommits})`);
  const measured = probe.commitTime(map.measuredAt);
  const base = probe.commitTime(baseSha);
  if (measured === undefined || base === undefined) reasons.push("could not read the commit times of the map's commit and the base");
  else {
    const days = (base - measured) / 86_400;
    if (days > limits.maxAgeDays) reasons.push(`the map is ${days.toFixed(1)} days older than the base (limit ${limits.maxAgeDays})`);
  }
  return reasons;
}

export interface E2eCoverageMapSelectionInput {
  /** The parsed map, or why there is none usable (missing file, malformed JSON, invalid schema). */
  map: E2eCoverageMapParse;
  baseSha: string;
  changedFiles: readonly E2eChangedFile[];
  probe: AncestryProbe;
  limits?: Partial<E2eCoverageMapLimits>;
  staticSelection: StaticE2eSelection;
}

/**
 * The selection the map and static analysis would make together. Fail closed: any reason makes the
 * decision full. The explain lists (`fromMap`, `uncoveredFiles`) are still filled when the map parses, so a
 * trial can see what a fresh map would have done.
 */
export function selectE2eSpecsFromCoverageMap(input: E2eCoverageMapSelectionInput): E2eCoverageMapSelection {
  const reasons: string[] = [];
  if (!input.staticSelection.decided) reasons.push(`static selection could not decide: ${input.staticSelection.reason}`);
  const fromStatic = input.staticSelection.decided ? [...new Set(input.staticSelection.specs)].sort() : [];
  if (!input.map.ok) {
    return { decision: "full", reasons: [`no usable E2E coverage map: ${input.map.reason}`, ...reasons], selectedSpecs: [], fromMap: [], fromStatic, uncoveredFiles: [], skippedSpecs: [] };
  }
  const map = input.map.map;
  const limits: E2eCoverageMapLimits = {
    maxAgeCommits: input.limits?.maxAgeCommits ?? DEFAULT_MAX_AGE_COMMITS,
    maxAgeDays: input.limits?.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS,
  };
  reasons.unshift(...e2eCoverageMapStaleness(map, input.baseSha, input.probe, limits));

  const specs = new Set(map.specs);
  const selectedBy = new Map<string, Set<string>>();
  const select = (spec: string, changed: string) => {
    const set = selectedBy.get(spec) ?? new Set<string>();
    set.add(changed);
    selectedBy.set(spec, set);
  };
  const uncovered = new Set<string>();
  for (const file of input.changedFiles) {
    // A rename or copy is judged by both names: the map must have seen the old one and the new one.
    const paths = [...new Set([file.oldPath, file.path].filter((path): path is string => Boolean(path)).map((path) => path.replace(/\\/g, "/")))];
    for (const path of paths) {
      if (specs.has(path)) {
        // The spec itself changed: run it, unless this name of it no longer exists.
        if (!(path === file.path && file.changeType === "deleted") && !(path === file.oldPath && path !== file.path && file.changeType === "renamed")) select(path, path);
        continue;
      }
      const coverage = map.files[path];
      if (!coverage) { uncovered.add(path); continue; }
      for (const entry of coverage) select(entry.spec, path);
    }
  }
  const uncoveredFiles = [...uncovered].sort();
  if (uncoveredFiles.length) reasons.push(`${uncoveredFiles.length} changed ${uncoveredFiles.length === 1 ? "file is" : "files are"} not in the map: ${uncoveredFiles.join(", ")}`);

  const fromMap = [...selectedBy.entries()].map(([spec, changed]) => ({ spec, changedFiles: [...changed].sort() })).sort((a, b) => a.spec.localeCompare(b.spec));
  const decision = reasons.length ? "full" : "map";
  const selected = decision === "map" ? [...new Set([...fromMap.map(({ spec }) => spec), ...fromStatic])].sort() : [];
  const chosen = new Set(selected);
  return {
    decision,
    reasons,
    selectedSpecs: selected,
    fromMap,
    fromStatic,
    uncoveredFiles,
    skippedSpecs: decision === "map" ? map.specs.filter((spec) => !chosen.has(spec)).sort() : [],
    measuredAt: map.measuredAt,
    producer: map.producer,
  };
}

/** Skipped specs that failed in a later full E2E run of the same change: the misses a trial counts. */
export function skippedSpecFailures(selection: E2eCoverageMapSelection, failedSpecs: readonly string[]): string[] {
  const skipped = new Set(selection.skippedSpecs);
  return [...new Set(failedSpecs.map((spec) => spec.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "")))].filter((spec) => skipped.has(spec)).sort();
}

/** Human-readable explain lines: the decision, which specs came from the map and why, what it did not cover. */
export function formatE2eCoverageMapExplain(selection: E2eCoverageMapSelection): string[] {
  const lines = [
    selection.decision === "map"
      ? `E2E coverage map (observe only): would run ${selection.selectedSpecs.length} of ${selection.selectedSpecs.length + selection.skippedSpecs.length} specs`
      : "E2E coverage map (observe only): would run the full E2E suite",
  ];
  if (selection.measuredAt) lines.push(`  map measured at ${selection.measuredAt.slice(0, 12)} by ${selection.producer?.tool ?? "unknown"}`);
  for (const reason of selection.reasons) lines.push(`  full because ${reason}`);
  for (const { spec, changedFiles } of selection.fromMap) lines.push(`  from map: ${spec} <- ${changedFiles.join(", ")}`);
  for (const spec of selection.fromStatic) lines.push(`  from static selection: ${spec}`);
  for (const file of selection.uncoveredFiles) lines.push(`  not in map: ${file}`);
  return lines;
}

export interface E2eCoverageMapConfig {
  /** Repository-relative or absolute path to the map file. */
  path: string;
  maxAgeCommits?: number;
  maxAgeDays?: number;
}

/**
 * `e2eCoverageMap` from `diffci.json` (preferred) or the `diffci` key of `package.json`. Undefined when not
 * configured; a configuration that is present but invalid is returned as an error, which reports full.
 */
export function readE2eCoverageMapConfig(repoPath: string): { ok: true; config: E2eCoverageMapConfig } | { ok: false; reason: string } | undefined {
  const read = (file: string): Record<string, unknown> | undefined => {
    try {
      const value = JSON.parse(readFileSync(join(repoPath, file), "utf8")) as unknown;
      return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch { return undefined; }
  };
  const dedicated = read("diffci.json");
  const pkg = dedicated?.e2eCoverageMap === undefined ? read("package.json")?.diffci : undefined;
  const raw = dedicated?.e2eCoverageMap ?? (typeof pkg === "object" && pkg !== null ? (pkg as Record<string, unknown>).e2eCoverageMap : undefined);
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || typeof (raw as Record<string, unknown>).path !== "string" || !((raw as Record<string, unknown>).path as string).trim()) {
    return { ok: false, reason: "e2eCoverageMap must be an object with a path" };
  }
  const record = raw as Record<string, unknown>;
  const config: E2eCoverageMapConfig = { path: record.path as string };
  for (const key of ["maxAgeCommits", "maxAgeDays"] as const) {
    if (record[key] === undefined) continue;
    if (typeof record[key] !== "number" || !Number.isFinite(record[key]) || (record[key] as number) < 0) return { ok: false, reason: `e2eCoverageMap.${key} must be a non-negative number` };
    config[key] = record[key] as number;
  }
  return { ok: true, config };
}

/** Reads the configured map file; a missing or unreadable file is a parse failure, which reports full. */
export function loadE2eCoverageMap(repoPath: string, config: E2eCoverageMapConfig): E2eCoverageMapParse {
  const file = isAbsolute(config.path) ? config.path : join(repoPath, config.path);
  if (!existsSync(file)) return { ok: false, reason: `the map file ${config.path} does not exist` };
  try { return parseE2eCoverageMap(readFileSync(file, "utf8")); }
  catch (error) { return { ok: false, reason: `the map file ${config.path} could not be read: ${(error as Error).message.split("\n")[0]}` }; }
}

/** An AncestryProbe backed by git in `repoPath`. Any git failure is `undefined`, never a guess. */
export function gitAncestryProbe(repoPath: string): AncestryProbe {
  const git = (args: string[]): { status: number; stdout: string } => {
    try { return { status: 0, stdout: execFileSync("git", args, { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() }; }
    catch (error) { return { status: typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : -1, stdout: "" }; }
  };
  const exists = (sha: string) => git(["cat-file", "-e", `${sha}^{commit}`]).status === 0;
  return {
    isAncestor(ancestor, descendant) {
      if (!exists(ancestor) || !exists(descendant)) return undefined;
      const result = git(["merge-base", "--is-ancestor", ancestor, descendant]);
      // 1 is git's "not an ancestor"; anything else is an error.
      return result.status === 0 ? true : result.status === 1 ? false : undefined;
    },
    commitsBetween(ancestor, descendant) {
      const result = git(["rev-list", "--count", `${ancestor}..${descendant}`]);
      const count = Number(result.stdout);
      return result.status === 0 && result.stdout !== "" && Number.isInteger(count) ? count : undefined;
    },
    commitTime(sha) {
      const result = git(["show", "-s", "--format=%ct", sha]);
      const time = Number(result.stdout);
      return result.status === 0 && result.stdout !== "" && Number.isFinite(time) ? time : undefined;
    },
  };
}
