// SPDX-License-Identifier: MIT
import { matchesGlob } from "../repo/test-discovery.js";
import { LOCKFILE_NAMES } from "../repo/lockfiles.js";

/**
 * Companion checks, phase 1 (issue #393): a change that normally needs a second file and shipped without it.
 *
 * A history scan of 13 public repositories found two gaps a plain diff gets right and that then fail CI or a
 * teammate's install after the push: a dependency change without its lockfile update, and a Rails migration
 * without the schema dump. This module is pure: it runs no command and makes no network call. The caller
 * supplies the changed paths and a reader for the file's text at the base and at the head.
 */
export type CompanionCode = "STALE_LOCKFILE" | "SCHEMA_DUMP_NOT_UPDATED";

export interface CompanionFinding {
  code: CompanionCode;
  /** The changed files that need the companion (manifests, Gemfiles or migrations), sorted. */
  files: string[];
  message: string;
  /** What to do about it, in one sentence. */
  fix: string;
}

export interface CompanionInput {
  /** Repository-relative posix paths the change touches (added, modified or deleted). */
  changedPaths: readonly string[];
  /** The file's text at the base commit, or undefined when it did not exist there. */
  readBase: (path: string) => string | undefined;
  /** The file's text at the head (or in the working tree), or undefined when it does not exist there. */
  readHead: (path: string) => string | undefined;
  /** Whether the file exists at the head, where that is cheaper than reading it (lockfiles can be large). */
  exists?: (path: string) => boolean;
}

const has = (input: CompanionInput, path: string): boolean => (input.exists ? input.exists(path) : input.readHead(path) !== undefined);

const JS_DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

const dirOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const joinPath = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);
const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const insideNodeModules = (path: string): boolean => path.split("/").includes("node_modules");

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Every declared dependency in the three install-affecting fields as `name -> "field:range"`. */
function declaredDependencies(manifest: Record<string, unknown> | undefined): Map<string, string> {
  const declared = new Map<string, string>();
  for (const field of JS_DEPENDENCY_FIELDS) {
    const group = manifest?.[field];
    if (group === null || typeof group !== "object" || Array.isArray(group)) continue;
    for (const [name, range] of Object.entries(group as Record<string, unknown>)) declared.set(`${field}\0${name}`, String(range));
  }
  return declared;
}

/** Names whose declaration was added, removed or changed between two manifests. */
function changedDependencyNames(base: Record<string, unknown> | undefined, head: Record<string, unknown> | undefined): string[] {
  const before = declaredDependencies(base);
  const after = declaredDependencies(head);
  const names = new Set<string>();
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(key) !== after.get(key)) names.add(key.slice(key.indexOf("\0") + 1));
  }
  return [...names].sort();
}

/** The glob list `package.json` `workspaces` and `pnpm-workspace.yaml` `packages:` declare for the root. */
function workspaceGlobs(input: CompanionInput): string[] {
  const globs: string[] = [];
  const workspaces = parseJson(input.readHead("package.json"))?.workspaces;
  const fromManifest = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown } | undefined)?.packages;
  if (Array.isArray(fromManifest)) globs.push(...fromManifest.filter((entry): entry is string => typeof entry === "string"));
  const pnpm = input.readHead("pnpm-workspace.yaml");
  if (pnpm !== undefined) {
    let inPackages = false;
    for (const line of pnpm.split(/\r?\n/)) {
      if (/^packages\s*:/.test(line)) { inPackages = true; continue; }
      if (inPackages && /^\S/.test(line) && line.trim() !== "" && !line.startsWith("#")) inPackages = false;
      const item = inPackages ? /^\s*-\s*(?:"([^"]*)"|'([^']*)'|([^#\s][^#]*?))\s*(?:#.*)?$/.exec(line) : undefined;
      const value = item ? (item[1] ?? item[2] ?? item[3]) : undefined;
      if (value) globs.push(value);
    }
  }
  return globs;
}

function inWorkspace(directory: string, globs: readonly string[]): boolean {
  let included = false;
  for (const glob of globs) {
    const negated = glob.startsWith("!");
    const pattern = (negated ? glob.slice(1) : glob).replace(/^\.\//, "").replace(/\/+$/, "");
    if (matchesGlob(directory, pattern)) included = !negated;
  }
  return included;
}

function lockfilesIn(directory: string, input: CompanionInput): string[] {
  return LOCKFILE_NAMES.map((name) => joinPath(directory, name)).filter((path) => has(input, path));
}

const INSTALL_COMMAND: Record<string, string> = {
  "package-lock.json": "npm install",
  "npm-shrinkwrap.json": "npm install",
  "pnpm-lock.yaml": "pnpm install",
  "yarn.lock": "yarn install",
  "bun.lock": "bun install",
  "bun.lockb": "bun install",
};

function staleJsLockfiles(input: CompanionInput): CompanionFinding[] {
  const changed = new Set(input.changedPaths);
  const manifests = [...changed].filter((path) => baseName(path) === "package.json" && !insideNodeModules(path) && has(input, path)).sort();
  if (!manifests.length) return [];
  const globs = workspaceGlobs(input);
  let cachedRoot: string[] | undefined;
  const rootLockfiles = (): string[] => (cachedRoot ??= lockfilesIn("", input));
  // lockfile group (the governing lockfile paths, joined) -> the manifests and dependency names behind it
  const groups = new Map<string, { lockfiles: string[]; files: string[]; names: Set<string> }>();
  for (const manifest of manifests) {
    const names = changedDependencyNames(parseJson(input.readBase(manifest)), parseJson(input.readHead(manifest)));
    if (!names.length) continue;
    const directory = dirOf(manifest);
    // The root lockfile governs the root package and every package its workspace globs include, even when a
    // stray lockfile sits beside the member; any other package is governed by a lockfile of its own directory.
    const governing = directory === "" || (rootLockfiles().length > 0 && inWorkspace(directory, globs)) ? rootLockfiles() : lockfilesIn(directory, input);
    if (!governing.length) continue;
    if (governing.some((lockfile) => changed.has(lockfile))) continue;
    const key = governing.join("\0");
    const group = groups.get(key) ?? { lockfiles: governing, files: [], names: new Set<string>() };
    group.files.push(manifest);
    for (const name of names) group.names.add(name);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    const names = [...group.names].sort();
    const shown = names.slice(0, 5).join(", ") + (names.length > 5 ? ` (+${names.length - 5} more)` : "");
    const lockfile = group.lockfiles[0]!;
    return {
      code: "STALE_LOCKFILE" as const,
      files: group.files,
      message: `${group.files.join(", ")} changed dependencies (${shown}) but ${group.lockfiles.join(", ")} was not updated`,
      fix: `Run \`${INSTALL_COMMAND[baseName(lockfile)] ?? "your package manager's install"}\` and include the updated ${lockfile} in this change.`,
    };
  });
}

/** One `gem` line reduced to what the lock depends on: name and version/source options, not `require:`. */
function normalizedGemLine(line: string): string | undefined {
  const match = /^\s*gem\s+(.*?)\s*$/.exec(line.replace(/\s+#.*$/, ""));
  if (!match) return undefined;
  const text = match[1]!
    .replace(/,\s*:?require\s*(?:=>|:)\s*(?:"[^"]*"|'[^']*'|\[[^\]]*\]|[^,\s]+)/g, "")
    .replace(/"/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return text;
}

function gemLines(text: string | undefined): Map<string, number> {
  const lines = new Map<string, number>();
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = normalizedGemLine(raw);
    if (line) lines.set(line, (lines.get(line) ?? 0) + 1);
  }
  return lines;
}

function gemNameOf(line: string): string {
  return /^'([^']+)'/.exec(line)?.[1] ?? line.split(/[,\s]/)[0]!;
}

function staleGemfileLocks(input: CompanionInput): CompanionFinding[] {
  const changed = new Set(input.changedPaths);
  const findings: CompanionFinding[] = [];
  for (const gemfile of [...changed].filter((path) => baseName(path) === "Gemfile" && has(input, path)).sort()) {
    const lockfile = `${gemfile}.lock`;
    if (!has(input, lockfile) || changed.has(lockfile)) continue;
    const before = gemLines(input.readBase(gemfile));
    const after = gemLines(input.readHead(gemfile));
    const differing = new Set<string>();
    for (const [line, count] of after) if (before.get(line) !== count) differing.add(gemNameOf(line));
    for (const [line, count] of before) if (after.get(line) !== count) differing.add(gemNameOf(line));
    if (!differing.size) continue;
    const names = [...differing].sort();
    findings.push({
      code: "STALE_LOCKFILE",
      files: [gemfile],
      message: `${gemfile} changed gems (${names.slice(0, 5).join(", ")}${names.length > 5 ? ` (+${names.length - 5} more)` : ""}) but ${lockfile} was not updated`,
      fix: `Run \`bundle install\` and include the updated ${lockfile} in this change.`,
    });
  }
  return findings;
}

const RAILS_MIGRATION = /^((?:.*\/)?)db\/(?:migrate|post_migrate)\/[^/]+\.rb$/;

function schemaDumpsNotUpdated(input: CompanionInput): CompanionFinding[] {
  const changed = new Set(input.changedPaths);
  const byApp = new Map<string, string[]>();
  for (const path of changed) {
    const match = RAILS_MIGRATION.exec(path);
    // Only a migration the change adds counts: editing an old one does not call for a new dump.
    if (!match || input.readBase(path) !== undefined || !has(input, path)) continue;
    byApp.set(match[1]!, [...(byApp.get(match[1]!) ?? []), path]);
  }
  const findings: CompanionFinding[] = [];
  for (const [prefix, migrations] of [...byApp].sort(([left], [right]) => left.localeCompare(right))) {
    const dumps = [`${prefix}db/schema.rb`, `${prefix}db/structure.sql`].filter((path) => has(input, path));
    if (!dumps.length || dumps.some((dump) => changed.has(dump))) continue;
    findings.push({
      code: "SCHEMA_DUMP_NOT_UPDATED",
      files: migrations.sort(),
      message: `${migrations.sort().join(", ")} added but ${dumps.join(" / ")} was not updated`,
      fix: `Run \`bin/rails db:migrate\` and include the updated ${dumps[0]} in this change.`,
    });
  }
  return findings;
}

/** The companion gaps in a change, in a stable order. Empty when the change needs nothing it lacks. */
export function companionFindings(input: CompanionInput): CompanionFinding[] {
  return [...staleJsLockfiles(input), ...staleGemfileLocks(input), ...schemaDumpsNotUpdated(input)];
}
