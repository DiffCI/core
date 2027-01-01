import { spawnSync } from "node:child_process";
import { dirname, posix } from "node:path";
import {
  type ChangeType,
  type ChangedFile,
  type GitCommitRange,
  type GitDelta,
  type GitDeltaAnalysis,
  type GitDeltaResult,
  type GitDeltaSummary,
  type RepositoryInventory,
} from "./types.js";
import { infrastructureRole, isComposeConfigFile, isDatabaseDefinitionPath, isImplicitlyLoadedFile, testScriptClosure } from "../repo/file-references.js";
import { classifyWorkflowChange, nestedPackageScripts } from "../repo/workflow-test-steps.js";
import { bunLockImpact } from "../repo/bun-lockfile.js";
import { npmLockAffectedDependencies, npmLockChangedTrees, npmMovedPackages } from "../repo/npm-lockfile.js";
import { pnpmChangedTrees, pnpmLockAffectedDependencies, pnpmDroppedWithoutBin, pnpmLockImporters, pnpmMovedPackages, pnpmWorkspaceLockImpact, type PnpmOverridesEdit } from "../repo/pnpm-lockfile.js";
import { yarnLockAffectedDependencies, yarnMovedPackages } from "../repo/yarn-lockfile.js";
import { yarnWorkspaceDirs, yarnWorkspaceLockImpact, yarnWorkspaceManifest, type YarnWorkspace } from "../repo/yarn-workspaces.js";
import { cargoLockChangedPackages, cargoManifestPinsOnly } from "../repo/cargo-lockfile.js";
import { goModuleChange } from "../repo/go-module-diff.js";
import { isGoDiscoveryIgnoredPath } from "../repo/adapters/go.js";
import { berryLockAffectedDependencies, berryMovedPackages, berryNodeModulesConfig, berryRuntimeConfig } from "../repo/yarn-berry-lockfile.js";
import { LOCKFILE, LOCKFILE_NAMES } from "../repo/lockfiles.js";
import { ciConfigPredicate, gitlabLocalIncludes, isConventionalCiConfigPath } from "./ci-config-paths.js";
import { inspectCiConfigChanges } from "./ci-config-findings.js";
import { CommitFiles, resolveObjects } from "./commit-files.js";
import { changedPythonSettings } from "../repo/django-settings.js";
import { denoConfigVersionOnly } from "../repo/deno.js";
import { vitestConfigIsSelectionNeutral } from "./vitest-config-change.js";

export { denoConfigVersionOnly };

export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const ZERO_SHA = "0000000000000000000000000000000000000000";

export interface AnalyzeGitDeltaOptions extends Partial<GitCommitRange> {
  repoPath?: string;
  findRenames?: string | boolean;
}

interface SpawnResult {
  stdout: string;
  stderr: string;
  status: number | null;
}

function runGit(
  args: readonly string[],
  repoPath: string | undefined,
): SpawnResult {
  const result = spawnSync("git", args, {
    cwd: repoPath,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    status: result.status,
  };
}

function runGitOrThrow(
  args: readonly string[],
  repoPath: string | undefined,
  context: string,
): string {
  const result = runGit(args, repoPath);
  if (result.status !== 0) {
    const message = result.stderr.trim() || result.stdout.trim() || "unknown error";
    throw new GitDiffError(`${context} failed: ${message}`, {
      command: `git ${args.join(" ")}`,
      stderr: result.stderr,
      exitCode: result.status ?? undefined,
    });
  }
  return result.stdout;
}

interface GitDiffErrorDetails {
  command?: string;
  stderr?: string;
  exitCode?: number;
}

class GitDiffError extends Error {
  readonly details: GitDiffErrorDetails;

  constructor(message: string, details: GitDiffErrorDetails = {}) {
    super(message);
    this.name = "GitDiffError";
    this.details = details;
  }
}

type StatusCode = "A" | "C" | "D" | "M" | "R" | "T" | "U" | "X" | "B";

const STATUS_TO_CHANGE_TYPE: Record<StatusCode, ChangeType> = {
  A: "added",
  C: "copied",
  D: "deleted",
  M: "modified",
  R: "renamed",
  T: "modified",
  U: "unmerged",
  X: "unknown",
  B: "unknown",
};

function mapStatusCode(code: string): ChangeType {
  const first = code.charAt(0) as StatusCode;
  return STATUS_TO_CHANGE_TYPE[first] ?? "unknown";
}

export function parseNameStatus(buffer: Buffer): ChangedFile[] {
  const text = buffer.toString("utf8");
  const tokens = text.split("\0");
  const files: ChangedFile[] = [];
  let i = 0;

  while (i < tokens.length) {
    const statusToken = tokens[i];
    if (!statusToken) {
      i += 1;
      continue;
    }

    const code = statusToken.charAt(0);
    const similarity =
      statusToken.length > 1 ? parseInt(statusToken.slice(1), 10) : undefined;
    i += 1;

    if (i >= tokens.length) {
      break;
    }
    const firstPath = tokens[i];
    i += 1;

    if (code === "R" || code === "C") {
      if (i >= tokens.length) {
        break;
      }
      const secondPath = tokens[i];
      i += 1;
      files.push({
        path: secondPath,
        oldPath: firstPath,
        changeType: mapStatusCode(code),
        similarityScore: Number.isFinite(similarity) ? similarity : undefined,
      });
    } else {
      files.push({
        path: firstPath,
        changeType: mapStatusCode(code),
      });
    }
  }

  return files;
}

/**
 * Parses `git diff-tree --numstat -z`. Each record is `added\tdeleted\tpath\0`, except a rename or copy:
 * `added\tdeleted\t\0old\0new\0`, an empty path followed by both paths as their own fields (#175).
 * `-z` leaves paths unquoted, so a path may itself contain a tab.
 */
export function parseNumstat(buffer: Buffer): Map<string, boolean> {
  const tokens = buffer.toString("utf8").split("\0");
  const binaryByNewPath = new Map<string, boolean>();

  for (let i = 0; i < tokens.length; i++) {
    const fields = tokens[i]!.split("\t");
    if (fields.length < 3) continue;
    const isBinary = fields[0]!.trimStart().startsWith("-");
    let path = fields.slice(2).join("\t");
    if (path === "") {
      path = tokens[i + 2] ?? "";
      i += 2;
    }
    if (path) binaryByNewPath.set(path, isBinary);
  }

  return binaryByNewPath;
}

export function normalizeDirectories(paths: Iterable<string>): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];

  for (const filePath of paths) {
    if (!filePath) continue;
    const dir = dirname(filePath);
    if (dir === ".") continue;
    if (!seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }

  dirs.sort((a, b) => a.localeCompare(b));
  return dirs;
}

/** Exported for tests only: each entry must match a real configuration file name. */
export const CONFIG_PATTERNS = [
  /^next\.config\./,
  /^tsconfig\.json$/,
  /^jsconfig\.json$/,
  // `tsconfig.base.json`, `tsconfig.test.json`, `jsconfig.build.json`: monorepos keep shared options in
  // the first and projects carry per-target variants of the rest (issue #141). Deliberately narrower
  // than type-program.ts's `tsconfig[^/]*\.json`, which would also match the package name
  // `tsconfig-paths.json`.
  /^tsconfig\.[^/]+\.json$/,
  /^jsconfig\.[^/]+\.json$/,
  /^eslint\.config\./,
  /^\.eslint/,
  /^postcss\.config\./,
  /^tailwind\.config\./,
  /^\.prettier/,
  /^prettier\.config\./,
  /^vitest\.config\./,
  // The workspace or projects file decides which projects, environments and globs Vitest runs (issue #140).
  /^vitest\.(?:workspace|projects)\./,
  /^jest\.config\./,
  // babel-jest transforms every test file with these; without this a .js/.ts babel.config or .babelrc.js was
  // classified as source with no importers and selected no tests (2026-11-11, #99).
  /^(?:babel\.config\.|\.babelrc)/,
  /^playwright\.config\./,
  /^webpack\.config\./,
  /^rollup\.config\./,
  /^esbuild\.config\./,
  // Only workflows and composite actions configure CI. Issue templates, CODEOWNERS and agent
  // instructions under .github/ do not (2026-10-21).
  /^\.github\/(?:workflows|actions)\//,
  /^\.docker/,
  /^Dockerfile/,
  /^docker-compose/,
  // ops/ and database/ are reported by their own signals below, not a second time as configuration
  // (2026-10-21).
  /^package\.json$/,
  /^package-lock\.json$/,
  /^yarn\.lock$/,
  /^pnpm-lock\.yaml$/,
  /^bun\.lockb$/,
  // Python projects (2026-11-06): what pytest, the interpreter and the installed packages are.
  /^pyproject\.toml$/,
  /^setup\.(?:py|cfg)$/,
  /^\.?pytest\.(?:ini|toml)$/,
  /^tox\.ini$/,
  /^noxfile\.py$/,
  /^requirements[^/]*\.(?:txt|in)$/,
  /^Pipfile(?:\.lock)?$/,
  /^(?:poetry|uv|pdm)\.lock$/,
  /^\.python-version$/,
  // Node version and package-manager settings (issue #142). Each decides how the suite is installed,
  // so a change falls back to the full suite; the entries make the reason name the file instead of
  // reporting it as unknown.
  /^\.nvmrc$/,
  /^\.node-version$/,
  /^\.npmrc$/,
  // Yarn Berry's own code (2026-11-23). `.yarnrc.yml` loads the package manager from `yarnPath:` and
  // its plugins from `plugins:`, so a binary or plugin is code that no file imports and that is not
  // named like a configuration. A change to only one of them selected no tests and was marked safe.
  // Editor SDKs under .yarn/sdks/ are not here: neither an install nor a test run loads them.
  /^\.yarn\/(?:releases|plugins)\//,
  // Mocha's configuration (issue #142). `.mocharc.json` reads as an asset by extension and
  // `.mocharc.js` as code with no importers, so neither reached the configuration signals; both
  // decide how the suite runs.
  /^\.mocharc(?:\.[^/]+)?$/,
  // Tool versions (issue #321). asdf, mise and Bun pick the toolchain the suite runs on, so a change
  // falls back to the full suite; these entries make the reason name the file instead of reporting it
  // as unknown.
  /^\.tool-versions$/,
  /^\.?mise(?:\.local)?\.toml$/,
  /^\.bun-version$/,
  // Zig (#456): build.zig is code that declares every module and test step, and build.zig.zon its
  // dependencies and minimum Zig version, in whichever package directory they sit. `.zigversion` pins
  // the compiler for Zig version managers.
  /(?:^|\/)build\.zig$/,
  /(?:^|\/)build\.zig\.zon$/,
  /^\.zigversion$/,
  // Blood: package.blood and workspace.blood declare the packages, their dependencies and the compiler
  // version; package.lock pins fetched packages.
  /(?:^|\/)package\.blood$/,
  /^workspace\.blood$/,
  /^package\.lock$/,
  // Angular workspace configuration (#592): declares project roots, builders, test targets and setup files.
  /(?:^|\/)angular\.json$/,
];

// Stage 1B fix (2026-08-21, docs/research/2026-08-21-stage1b-*.md): root-caused in Stage 1A's fallback-
// composition analysis - dependencyManifestChanged previously fired on ANY change to the root
// package.json, including fields with zero behavioral effect (description, keywords, author, homepage,
// license, contributors, bugs, repository). Content comparison must also clear the generic config
// flag for that file, otherwise the path-based rule still forces FULL fallback.
// Only explicitly understood descriptive fields may be ignored. Unknown fields can configure
// tools (including DiffCI itself), so a behavioral-field allowlist is unsafe.
//
// Added with a reason each (#48):
//   - `maintainers`: npm registry metadata, like `author` and `contributors`; no installer, runner or
//     bundler reads it.
// Deliberately NOT ignored, so a change still forces a full run:
//   - `engines`: Yarn Classic fails the install on a mismatch, and npm does under `engine-strict`.
//   - `packageManager`: Corepack picks the package manager (and its version) from it.
//   - `sideEffects`: bundlers (webpack, Rollup, esbuild) use it to drop modules, so a bundled test can
//     change.
//   - `browserslist`: Babel preset-env, Autoprefixer and SWC compile against it, which changes the code
//     babel-jest and similar transforms hand to the tests.
//   - `prettier`, `eslintConfig`, `jest` and other tool configuration: the tool reads its options here.
const PACKAGE_JSON_METADATA_FIELDS = new Set([
  "description", "keywords", "author", "contributors", "maintainers", "homepage", "license", "bugs", "repository",
]);

/** Narrows a path-based "package.json changed" signal to whether any behaviorally-relevant field
 * actually changed, given both versions' raw content. Returns true (never narrows) whenever either
 * side is missing/unparseable - a file that was added, deleted, or became invalid JSON is unambiguously
 * not a case for field-level narrowing, and an unparseable "before" or "after" state means there is
 * nothing safe to compare. This function only ever narrows true -> false, never invents a change that
 * a path-based check didn't already flag. */
export function hasRelevantPackageJsonChange(oldContent: string | undefined, newContent: string | undefined): boolean {
  if (oldContent === undefined || newContent === undefined) return true;
  let oldJson: Record<string, unknown>;
  let newJson: Record<string, unknown>;
  try {
    oldJson = JSON.parse(oldContent);
    newJson = JSON.parse(newContent);
  } catch {
    return true;
  }
  if (!oldJson || !newJson || Array.isArray(oldJson) || Array.isArray(newJson) ||
      typeof oldJson !== "object" || typeof newJson !== "object") return true;
  return [...new Set([...Object.keys(oldJson), ...Object.keys(newJson)])].some((field) =>
    !PACKAGE_JSON_METADATA_FIELDS.has(field) && JSON.stringify(oldJson[field]) !== JSON.stringify(newJson[field]));
}

/**
 * Fields whose change cannot alter how `npm test` runs, but which a test may read (a release test
 * asserting `version`, a packaging test reading `files`). 2026-10-21 telemetry: `version` alone was the
 * only package.json change in 18 of one dogfood repository's 84 full runs, and non-test scripts in 15 more.
 *
 * `man` (#48): npm links the listed pages on a global install; nothing reads it while tests run, but a
 * packaging test may check the paths, so it is data rather than metadata.
 */
const PACKAGE_JSON_DATA_FIELDS = new Set(["version", "files", "private", "publishConfig", "funding", "mcpName", "man"]);

function parsePackageScripts(content: string | undefined): unknown {
  if (content === undefined) return undefined;
  try { return (JSON.parse(content) as { scripts?: unknown } | null)?.scripts; } catch { return undefined; }
}

function scriptRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

const TEST_FILE_WORD = /^(?:\.\/)?[A-Za-z0-9._@+\-/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * The test files a test-closure script edit adds to or removes from an explicit file list, or
 * undefined when the edit is anything else (2026-10-28). One dogfood repository's `test` script lists ~60 test
 * files by path; agents add one to it in most commits that add a test, and every such edit forced the
 * full suite (5 of the first 42 replayed commits). Only an insertion or removal of whole words that are
 * test-file paths, inside an `&&` phase that runs `--test`, qualifies: the remaining words, in order,
 * must be identical, so no flag, runner or other argument changed.
 */
export function testListEdit(oldBody: string, newBody: string): { added: string[]; removed: string[] } | undefined {
  const phases = (body: string) => body.split("&&").map((phase) => phase.trim().split(/\s+/).filter(Boolean));
  const oldPhases = phases(oldBody);
  const newPhases = phases(newBody);
  if (oldPhases.length !== newPhases.length) return undefined;
  const added: string[] = [];
  const removed: string[] = [];
  for (let i = 0; i < oldPhases.length; i++) {
    const before = oldPhases[i]!;
    const after = newPhases[i]!;
    const beforeSet = new Set(before);
    const afterSet = new Set(after);
    const phaseAdded = after.filter((word) => !beforeSet.has(word));
    const phaseRemoved = before.filter((word) => !afterSet.has(word));
    if (phaseAdded.length === 0 && phaseRemoved.length === 0) {
      if (before.join(" ") !== after.join(" ")) return undefined; // reordered or duplicated words
      continue;
    }
    if (!before.includes("--test") || !after.includes("--test")) return undefined;
    if (![...phaseAdded, ...phaseRemoved].every((word) => TEST_FILE_WORD.test(word))) return undefined;
    const kept = (words: string[], dropped: string[]) => words.filter((word) => !dropped.includes(word)).join(" ");
    if (kept(before, phaseRemoved) !== kept(after, phaseAdded)) return undefined;
    added.push(...phaseAdded.map((word) => word.replace(/^\.\//, "")));
    removed.push(...phaseRemoved.map((word) => word.replace(/^\.\//, "")));
  }
  return { added, removed };
}

const DEPENDENCY_FIELDS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);

/** Exact root requests for the supported Yarn layouts. Unlike scriptRecord, never discard an
 * invalid dependency value: an omitted root would make the lockfile attribution incomplete. */
function yarnDirectDependencies(content: string | undefined, berry = false, workspaceRoot = false) {
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(content ?? "") as Record<string, unknown>; } catch { return undefined; }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return undefined;
  if (berry && manifest.name !== undefined && typeof manifest.name !== "string") return { unsupportedField: "name" };
  // A workspace declaration routes the root to workspace analysis. It isn't itself a rejection.
  if (!workspaceRoot && manifest.workspaces !== undefined) return undefined;
  const unsupportedField = ["resolutions", "flat", "installConfig", "peerDependencies", "bundledDependencies", "bundleDependencies",
    ...(berry ? ["dependenciesMeta", "peerDependenciesMeta"] : [])].find((field) => manifest[field] !== undefined);
  if (unsupportedField) return { unsupportedField };
  if (berry && /yarn_/i.test(JSON.stringify(manifest.scripts ?? {}))) return { unsupportedField: "scripts" };
  if (manifest.packageManager !== undefined && (typeof manifest.packageManager !== "string" || !(berry ? /^yarn@[234]\.\d+\.\d+(?:\+sha(?:224|512)\.[a-f0-9]+)?$/ : /^yarn@1\.\d+\.\d+$/).test(manifest.packageManager))) return { unsupportedField: "packageManager" };
  const direct: Record<string, string> = Object.create(null);
  for (const field of DEPENDENCY_FIELDS) {
    const record = manifest[field];
    if (record === undefined) continue;
    if (!record || typeof record !== "object" || Array.isArray(record)) return { unsupportedField: field };
    for (const [name, request] of Object.entries(record)) {
      if (typeof request !== "string" || (Object.hasOwn(direct, name) && direct[name] !== request)) return { unsupportedField: field };
      direct[name] = request;
    }
  }
  return { direct };
}

/** Inspect the same workspace layout at both commits. No install, working-tree globbing, or
 * resolution by package name alone. Only an edit to existing registry requests can accompany
 * the lockfile. Root manifest changes and unrelated configuration retain the global signal. */
function yarnWorkspaceChange(base: string, head: string, repo: string | undefined, commits: CommitFiles, root: string,
  rootDirect: Record<string, string>, oldLock: string, newLock: string, berry: boolean, edits: ChangedFile[]) {
  const manifest = yarnWorkspaceManifest(root);
  if (!manifest?.workspaces || (!berry && manifest.private !== true)) return undefined;
  const snapshots: Map<string, YarnWorkspace>[] = [];
  for (const sha of [base, head]) {
    const paths = workspaceFilesAtSha(sha, repo);
    if (!paths.includes("yarn.lock") || !paths.includes("package.json") || paths.some((path) =>
      (path !== "yarn.lock" && LOCKFILE.test(posix.basename(path))) || (path !== ".yarnrc.yml"
        && /^(?:\.yarnrc(?:\.yml)?|\.npmrc|pnpm-workspace\.yaml|\.env\.yarn)$/.test(posix.basename(path))))) return undefined;
    const dirs = yarnWorkspaceDirs(manifest.workspaces, paths);
    if (!dirs || edits.some((file) => file.changeType !== "modified" || !dirs.includes(posix.dirname(file.path)))) return undefined;
    commits.prefetch([sha], dirs.map((dir) => `${dir}/package.json`));
    const members = new Map<string, YarnWorkspace>();
    for (const dir of [".", ...dirs]) {
      const content = dir === "." ? root : commits.read(sha, `${dir}/package.json`);
      const direct = dir === "." ? rootDirect : yarnDirectDependencies(content, berry)?.direct;
      if (!direct) return undefined;
      const pkg = dir === "." ? manifest : yarnWorkspaceManifest(content!);
      if (!pkg || (dir !== "." && pkg.packageManager !== undefined)) return undefined;
      members.set(dir, { name: pkg.name, direct });
    }
    snapshots.push(members);
  }
  const [before, after] = snapshots;
  if (before.size !== after.size) return undefined;
  for (const { path } of edits) {
    const change = packageJsonChange(commits.read(base, path), commits.read(head, path));
    if (change.kind !== "dependencies" || !change.specifiersOnly) return undefined;
  }
  return yarnWorkspaceLockImpact(oldLock, newLock, before, after, berry);
}

export interface PackageJsonChange {
  kind: "metadata" | "data" | "dependencies" | "behavioral";
  /** Test files a test-list edit added to the test script; they are now part of the suite. */
  testScriptAddedPaths: string[];
  /** Dependency names whose entry changed, when `kind` is `dependencies`. */
  changedDependencies: string[];
  /** `kind` is `dependencies` and the edit only changed the request of a dependency that stays in
   * the same field (no addition, removal or move between fields, and nothing but metadata besides). */
  specifiersOnly: boolean;
}

/**
 * How a modified package.json changed:
 *   - `metadata`: only descriptive fields (hasRelevantPackageJsonChange is false);
 *   - `data`: only PACKAGE_JSON_DATA_FIELDS, scripts outside the test closure (`test`, its lifecycle
 *     hooks, install hooks, and every script they name) on either side, and test-list edits (see
 *     testListEdit) - tests may read the file, so it is resolved by reference rather than ignored;
 *   - `dependencies`: as `data`, plus changed entries in dependencies, devDependencies or
 *     optionalDependencies. Which tests that affects depends on the lockfile and on who imports each
 *     package, so the caller decides, and stays behavioral when it cannot;
 *   - `behavioral`: anything else, including peerDependencies, overrides, engines, type, exports,
 *     workspaces and unparseable JSON.
 */
export function packageJsonChange(oldContent: string | undefined, newContent: string | undefined): PackageJsonChange {
  const result = (kind: PackageJsonChange["kind"], testScriptAddedPaths: string[] = [], changedDependencies: string[] = [], specifiersOnly = false): PackageJsonChange =>
    ({ kind, testScriptAddedPaths, changedDependencies, specifiersOnly });
  if (!hasRelevantPackageJsonChange(oldContent, newContent)) return result("metadata");
  let oldJson: Record<string, unknown>;
  let newJson: Record<string, unknown>;
  try {
    oldJson = JSON.parse(oldContent!);
    newJson = JSON.parse(newContent!);
  } catch {
    return result("behavioral");
  }
  const oldScripts = scriptRecord(oldJson.scripts);
  const newScripts = scriptRecord(newJson.scripts);
  if (!oldScripts || !newScripts) return result("behavioral");
  const closure = new Set([...testScriptClosure(oldScripts), ...testScriptClosure(newScripts)]);
  const added = new Set<string>();
  const dependencies = new Set<string>();
  let specifiersOnly = true;
  for (const field of new Set([...Object.keys(oldJson), ...Object.keys(newJson)])) {
    if (PACKAGE_JSON_METADATA_FIELDS.has(field)) continue;
    if (JSON.stringify(oldJson[field]) === JSON.stringify(newJson[field])) continue;
    if (PACKAGE_JSON_DATA_FIELDS.has(field)) { specifiersOnly = false; continue; }
    if (DEPENDENCY_FIELDS.has(field)) {
      const before = scriptRecord(oldJson[field]);
      const after = scriptRecord(newJson[field]);
      if (!before || !after) return result("behavioral");
      for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[name] === after[name]) continue;
        dependencies.add(name);
        if (before[name] === undefined || after[name] === undefined) specifiersOnly = false;
      }
      continue;
    }
    if (field !== "scripts") return result("behavioral");
    specifiersOnly = false;
    for (const name of new Set([...Object.keys(oldScripts), ...Object.keys(newScripts)])) {
      if (oldScripts[name] === newScripts[name] || !closure.has(name)) continue;
      const edit = oldScripts[name] !== undefined && newScripts[name] !== undefined ? testListEdit(oldScripts[name]!, newScripts[name]!) : undefined;
      if (!edit) return result("behavioral");
      for (const path of edit.added) added.add(path);
    }
  }
  return dependencies.size > 0
    ? result("dependencies", [...added].sort(), [...dependencies].sort(), specifiersOnly)
    : result("data", [...added].sort());
}

export interface PackageJsonChangeWithOverrides extends PackageJsonChange {
  /** The root manifest's `pnpm.overrides` on each side, when the edit changed them. Only a pnpm
   * lockfile that records exactly these overrides can account for the edit. */
  pnpmOverrides?: PnpmOverridesEdit;
}

function pnpmOverridesOf(json: Record<string, unknown>): Record<string, string> | undefined {
  const pnpm = json.pnpm;
  if (pnpm === undefined) return {};
  if (!pnpm || typeof pnpm !== "object" || Array.isArray(pnpm)) return undefined;
  const overrides = (pnpm as Record<string, unknown>).overrides;
  if (overrides === undefined) return {};
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return undefined;
  return Object.values(overrides).every((value) => typeof value === "string") ? { ...overrides as Record<string, string> } : undefined;
}

/** `content` without `pnpm.overrides`, so the rest of the manifest can be classified on its own. */
function withoutPnpmOverrides(json: Record<string, unknown>): string {
  const { pnpm, ...rest } = json;
  if (pnpm && typeof pnpm === "object" && !Array.isArray(pnpm)) {
    const { overrides: _overrides, ...others } = pnpm as Record<string, unknown>;
    if (Object.keys(others).length > 0) return JSON.stringify({ ...rest, pnpm: others });
  }
  return JSON.stringify(rest);
}

/**
 * packageJsonChange, except that an edit whose only behavioral part is the root's `pnpm.overrides` is
 * a dependency edit (#350): a security pin such as `"esbuild": ">=0.28.1"` changes what pnpm installs,
 * which the lockfile shows, so it is attributed like a bumped dependency. It is never narrowed here:
 * the caller needs a pnpm lockfile whose `overrides` section matches `pnpmOverrides`.
 */
export function packageJsonChangeWithPnpmOverrides(oldContent: string | undefined, newContent: string | undefined): PackageJsonChangeWithOverrides {
  const change = packageJsonChange(oldContent, newContent);
  if (change.kind !== "behavioral" || oldContent === undefined || newContent === undefined) return change;
  let oldJson: Record<string, unknown>;
  let newJson: Record<string, unknown>;
  try {
    oldJson = JSON.parse(oldContent) as Record<string, unknown>;
    newJson = JSON.parse(newContent) as Record<string, unknown>;
  } catch { return change; }
  if (!oldJson || !newJson || Array.isArray(oldJson) || Array.isArray(newJson) || typeof oldJson !== "object" || typeof newJson !== "object") return change;
  const before = pnpmOverridesOf(oldJson);
  const after = pnpmOverridesOf(newJson);
  if (!before || !after || JSON.stringify(Object.entries(before).sort()) === JSON.stringify(Object.entries(after).sort())) return change;
  const rest = packageJsonChange(withoutPnpmOverrides(oldJson), withoutPnpmOverrides(newJson));
  if (rest.kind === "behavioral") return change;
  // The lockfile accounts for the whole edit, like a request-only bump, so no reader is needed unless the
  // manifest also changed data fields (a test may assert on those).
  const accounted = rest.kind === "metadata" || (rest.kind === "dependencies" && rest.specifiersOnly);
  return { ...rest, kind: "dependencies", specifiersOnly: accounted, pnpmOverrides: { before, after } };
}

/**
 * The files a package.json edit remaps through `exports`, when that is its only behavioral change
 * (2026-11-06: LobeHub's model-bank moved `./qwen` from `./src/aiModels/qwen.ts` to
 * `./src/aiModels/qwen/index.ts` and ran the full suite). An importer of a remapped subpath resolves to
 * one of these targets at one side of the change, so the targets' dependents bound it. Returns the
 * `./`-relative targets of every changed subpath on both sides, or undefined when anything else
 * changed, a subpath or target is a pattern (`*`), or a target is not a `./` path.
 */
export function exportsRemapTargets(oldContent: string | undefined, newContent: string | undefined): { targets: string[]; dataChanged: boolean } | undefined {
  let oldJson: Record<string, unknown>;
  let newJson: Record<string, unknown>;
  try {
    oldJson = JSON.parse(oldContent ?? "");
    newJson = JSON.parse(newContent ?? "");
  } catch {
    return undefined;
  }
  const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  if (!isRecord(oldJson) || !isRecord(newJson)) return undefined;
  if (JSON.stringify(oldJson.exports) === JSON.stringify(newJson.exports)) return undefined;
  const without = (json: Record<string, unknown>) => JSON.stringify({ ...json, exports: undefined });
  const rest = packageJsonChange(without(oldJson), without(newJson));
  if (rest.kind !== "metadata" && rest.kind !== "data") return undefined;
  if (JSON.stringify(parsePackageScripts(oldContent)) !== JSON.stringify(parsePackageScripts(newContent))) return undefined;
  // A string, an array or an object of conditions at the top level is the "." export.
  const subpaths = (value: unknown): Record<string, unknown> | undefined => {
    if (value === undefined) return {};
    if (typeof value === "string" || Array.isArray(value)) return { ".": value };
    if (!isRecord(value)) return undefined;
    const keys = Object.keys(value);
    if (keys.every((key) => key.startsWith("."))) return value;
    return keys.some((key) => key.startsWith(".")) ? undefined : { ".": value };
  };
  const before = subpaths(oldJson.exports);
  const after = subpaths(newJson.exports);
  if (!before || !after) return undefined;
  const targets = new Set<string>();
  const collect = (value: unknown): boolean => {
    if (value === null) return true;
    if (typeof value === "string") {
      if (!value.startsWith("./") || value.includes("*")) return false;
      targets.add(value);
      return true;
    }
    if (Array.isArray(value)) return value.every(collect);
    return isRecord(value) && Object.values(value).every(collect);
  };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    if (key.includes("*") || !collect(before[key]) || !collect(after[key])) return undefined;
  }
  return { targets: [...targets].sort(), dataChanged: rest.kind === "data" };
}

/** packageJsonChange's kind, with a dependency change reported as behavioral. */
export function packageJsonChangeKind(oldContent: string | undefined, newContent: string | undefined): "metadata" | "data" | "behavioral" {
  const { kind } = packageJsonChange(oldContent, newContent);
  return kind === "dependencies" ? "behavioral" : kind;
}

/**
 * Paths analyzeGitDelta asks for at both commits, read together before it starts (commit-files.ts). A path left
 * out here only costs its own `git show`; one never asked for only costs its bytes in the batch.
 */
function likelyReads(changedPaths: readonly string[]): Set<string> {
  const paths = new Set(["package.json", ".gitlab-ci.yml"]);
  for (const path of changedPaths) {
    const name = posix.basename(path);
    const manifest = name === "package.json";
    if (manifest || name === "settings.py" || LOCKFILE.test(name) || /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path) || /^action\.ya?ml$/i.test(name)
      || /^(?:vitest\.config\.[cm]?[jt]s|Cargo\.(?:toml|lock)|go\.(?:mod|sum))$/.test(path)) paths.add(path);
    if (!manifest && !LOCKFILE.test(name)) continue;
    // Which lockfile governs a manifest, and whether a second package manager is present.
    for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
      for (const lockfile of LOCKFILE_NAMES) paths.add(dir === "." ? lockfile : `${dir}/${lockfile}`);
      if (dir === "." || dir === "/") break;
    }
  }
  return paths;
}

/**
 * What a change to a nested npm package's package.json and package-lock.json moved in its own node_modules,
 * or undefined when it is not modelled: an enclosing package installs for it (npm or pnpm workspaces), a
 * second lockfile sits beside it, a script or another behavioral field changed, a local dependency changed,
 * the lockfile does not follow the manifest, or a development dependency moved (the test runner is one).
 */
function nestedNpmChange(dir: string, files: readonly ChangedFile[], baseSha: string, headSha: string, commits: CommitFiles) {
  const manifestPath = `${dir}/package.json`;
  const lockPath = `${dir}/package-lock.json`;
  if (files.some((file) => file.changeType !== "modified" && [file.path, file.oldPath].some((path) => path === manifestPath || path === lockPath))) return undefined;
  const shas = [baseSha, headSha];
  const enclosing: string[] = [];
  for (let up = posix.dirname(dir); ; up = posix.dirname(up)) { enclosing.push(up === "." ? "" : `${up}/`); if (up === ".") break; }
  const others = LOCKFILE_NAMES.filter((name) => name !== "package-lock.json").map((name) => `${dir}/${name}`);
  commits.prefetch(shas, [manifestPath, lockPath, `${dir}/pnpm-workspace.yaml`, ...others, ...enclosing.flatMap((prefix) => [`${prefix}package.json`, `${prefix}pnpm-workspace.yaml`])]);
  const record = (sha: string, path: string): Record<string, unknown> | undefined => {
    try { const value: unknown = JSON.parse(commits.read(sha, path) ?? ""); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; } catch { return undefined; }
  };
  for (const sha of shas) {
    if ([`${dir}/pnpm-workspace.yaml`, ...others].some((path) => commits.read(sha, path) !== undefined)) return undefined;
    for (const prefix of enclosing) {
      if (commits.read(sha, `${prefix}pnpm-workspace.yaml`) !== undefined) return undefined;
      if (commits.read(sha, `${prefix}package.json`) !== undefined && record(sha, `${prefix}package.json`)?.workspaces !== undefined) return undefined;
      if (commits.read(sha, `${prefix}package.json`) !== undefined && !record(sha, `${prefix}package.json`)) return undefined;
    }
  }
  const manifests = shas.map((sha) => record(sha, manifestPath));
  if (manifests.some((manifest) => !manifest || manifest.workspaces !== undefined)) return undefined;
  const direct = new Set<string>();
  const development = new Set<string>();
  for (const manifest of manifests) {
    for (const field of DEPENDENCY_FIELDS) {
      const requests = scriptRecord(manifest![field]);
      if (!requests) return undefined;
      for (const [name, request] of Object.entries(requests)) {
        if (/^(?:workspace|link|file|portal):/.test(request)) return undefined;
        direct.add(name);
        if (field === "devDependencies") development.add(name);
      }
    }
  }
  const [before, after] = shas.map((sha) => commits.read(sha, manifestPath));
  const change = packageJsonChange(before, after);
  if (change.kind === "behavioral" || JSON.stringify(parsePackageScripts(before)) !== JSON.stringify(parsePackageScripts(after))) return undefined;
  const [oldLock, newLock] = shas.map((sha) => commits.read(sha, lockPath));
  const dependencies = npmLockAffectedDependencies(oldLock, newLock, [...direct]);
  const moved = npmLockChangedTrees(oldLock, newLock);
  if (!dependencies || !moved || !change.changedDependencies.every((name) => dependencies.includes(name))) return undefined;
  if (dependencies.some((name) => development.has(name))) return undefined;
  return { dir, declared: [...direct].sort(), dependencies, moved, movedPackages: npmMovedPackages(oldLock, newLock, moved), manifestKind: change.kind, specifiersOnly: change.specifiersOnly };
}

/** Lockfile attribution needs a complete manifest inventory at both revisions. A link or
 * submodule can conceal an additional workspace, so don't infer membership from its path. */
function workspaceFilesAtSha(sha: string, repoPath: string | undefined): string[] {
  const listing = runGit(["ls-tree", "-r", "--full-tree", "-z", sha], repoPath);
  if (listing.status !== 0 || !listing.stdout.endsWith("\0")) return [];
  const paths: string[] = [];
  for (const row of listing.stdout.slice(0, -1).split("\0")) {
    if (!/^100(?:644|755) blob [a-f0-9]+\t./.test(row) || row.includes("\ufffd")) return [];
    paths.push(row.slice(row.indexOf("\t") + 1));
  }
  return paths;
}

/** Root entries include directories and gitlinks, which recursive file inventories can omit. */
function readRootPathsAtSha(sha: string, repoPath: string | undefined): ReadonlySet<string> | undefined {
  const result = runGit(["ls-tree", "--full-tree", "--name-only", "-z", sha], repoPath);
  if (result.status !== 0 || !result.stdout.endsWith("\0")) return undefined;
  const paths = result.stdout.slice(0, -1).split("\0");
  // An absence decision needs a complete listing. Keep whitespace and backslashes literal.
  if (paths.some((path) => !path || path === "." || path === ".." || path.includes("/"))) return undefined;
  const roots = new Set(paths);
  return roots.size === paths.length ? roots : undefined;
}

/** Do not narrow Berry when tracked runtime setup advertises an override or a nested Yarn config.
 * This supplements the actual process environment check; it does not execute CI or shell scripts. */
function berrySetupSupported(sha: string, repoPath: string | undefined, commits: CommitFiles): boolean {
  const listing = runGit(["ls-tree", "-r", "--full-tree", "--name-only", "-z", sha], repoPath);
  if (listing.status !== 0 || !listing.stdout.endsWith("\0")) return false;
  const paths = listing.stdout.slice(0, -1).split("\0");
  if (paths.some((path) => !path || (path !== ".yarnrc.yml" && /(?:^|\/)\.yarnrc(?:\.yml)?$/.test(path)))) return false;
  const setup = paths.filter((path) => /\.(?:ya?ml|sh|bash|zsh)$/.test(path) || /(?:^|\/)(?:Dockerfile|Jenkinsfile|\.env[^/]*)$/.test(path));
  if (setup.length > 500) return false;
  commits.prefetch([sha], setup);
  return setup.every((path) => {
    const content = commits.read(sha, path);
    return content !== undefined && content.length <= 65_536 && !/yarn_/i.test(content);
  });
}

/**
 * Test-runner and transform configurations that apply to the tests of the directory that holds them, so
 * a workspace package's copy configures that package's tests like a root one configures the root's
 * (issue #117). `CONFIG_PATTERNS` is anchored at the repository root; without this a lone
 * `packages/web/jest.config.js` or `packages/web/babel.config.js` change gave a SELECTIVE plan with no tests.
 */
const NESTED_TEST_CONFIG = /^(?:jest\.config\.|vitest\.(?:config|workspace|projects)\.|babel\.config\.|\.babelrc)/;

/** Exported for tests only: a test-runner or transform configuration below the repository root. */
export function isNestedTestConfig(path: string): boolean {
  const segments = path.split("/");
  return segments.length > 1 && !segments.includes("node_modules") && NESTED_TEST_CONFIG.test(segments[segments.length - 1]!);
}

/** `isCiConfig` defaults to names alone; analyzeGitDelta also passes what GitLab `include` reaches. */
export function computeAnalysis(files: ChangedFile[], isCiConfig: (path: string) => boolean = isConventionalCiConfigPath): GitDeltaAnalysis {
  const paths = files.flatMap((f) =>
    f.oldPath ? [f.path, f.oldPath] : [f.path],
  );

  const matching = (test: (p: string) => boolean) => [...new Set(paths.filter(test))].sort();
  const signalPaths: NonNullable<GitDeltaAnalysis["signalPaths"]> = {
    config: matching((p) => CONFIG_PATTERNS.some((pattern) => pattern.test(p)) || isNestedTestConfig(p) || isComposeConfigFile(p)),
    dependencyManifest: matching((p) => p === "package.json"),
    lockfile: matching((p) => LOCKFILE.test(p)),
    workflow: matching(isCiConfig),
    infrastructure: matching((p) => infrastructureRole(p) === "definition" && !isComposeConfigFile(p)),
    // The same predicate the impact classifier uses, so a file it calls a database definition also falls back
    // (it used to fall back for `database/` only; a nested schema was an unknown file, a top-level prisma/ none).
    database: matching(isDatabaseDefinitionPath),
  };

  return {
    empty: files.length === 0,
    configChanged: signalPaths.config!.length > 0,
    dependencyManifestChanged: signalPaths.dependencyManifest!.length > 0,
    lockfileChanged: signalPaths.lockfile!.length > 0,
    workflowChanged: signalPaths.workflow!.length > 0,
    infrastructureChanged: signalPaths.infrastructure!.length > 0,
    databaseChanged: signalPaths.database!.length > 0,
    signalPaths,
  };
}

export function summarize(files: ChangedFile[]): GitDeltaSummary {
  const s = {
    added: 0,
    modified: 0,
    deleted: 0,
    renamed: 0,
    copied: 0,
    unmerged: 0,
    unknown: 0,
    total: files.length,
  };

  for (const file of files) {
    switch (file.changeType) {
      case "added":
        s.added += 1;
        break;
      case "modified":
        s.modified += 1;
        break;
      case "deleted":
        s.deleted += 1;
        break;
      case "renamed":
        s.renamed += 1;
        break;
      case "copied":
        s.copied += 1;
        break;
      case "unmerged":
        s.unmerged += 1;
        break;
      default:
        s.unknown += 1;
        break;
    }
  }

  return s;
}

export function resolveCommitParents(sha: string, repoPath: string | undefined): string[] {
  const output = runGitOrThrow(["rev-list", "--parents", "-n", "1", sha], repoPath, "Resolve commit parents").trim();
  const parts = output.split(/\s+/);
  return parts.slice(1); // first token is the commit itself
}

function validateCommits(
  baseSha: string,
  headSha: string,
  repoPath: string | undefined,
): void {
  for (const sha of [baseSha, headSha]) {
    if (!sha || sha === ZERO_SHA || (!/^[0-9a-f]{4,40}$/i.test(sha) && !/^[A-Za-z0-9/_.^~@-]+$/i.test(sha))) {
      throw new GitDiffError(`Invalid commit SHA: ${sha}`);
    }
  }

  const commits = [baseSha, headSha].filter((sha) => sha !== EMPTY_TREE_SHA);
  if (resolveObjects(repoPath, commits.map((sha) => `${sha}^{commit}`))?.every(({ type }) => type === "commit")) return;
  for (const sha of commits) {
    runGitOrThrow(["cat-file", "-t", `${sha}^{commit}`], repoPath, "SHA validation");
  }
}

function headHasParent(headSha: string, repoPath: string | undefined): boolean {
  const parents = resolveCommitParents(headSha, repoPath);
  return parents.length > 0;
}

/**
 * Canonical HEAD file inventory (see RepositoryInventory). One `git ls-tree` per analysis - cheap
 * (~tens of ms for ~10k paths) and already co-located with the only code that knows repoPath+headSha.
 * Failure is NOT fatal: returns undefined so the delta analysis still succeeds and relationship-based
 * classification simply stays inert (conservative: affected files remain "unknown" -> fallback).
 */
export function readRepositoryInventory(headSha: string, repoPath: string | undefined): RepositoryInventory | undefined {
  const result = runGit(["ls-tree", "-r", "--name-only", "-z", headSha], repoPath);
  if (result.status !== 0) return undefined;
  const files = new Set(result.stdout.split("\0").filter((p) => p.length > 0));
  if (files.size === 0) return undefined; // an empty listing is never a trustworthy inventory
  return { headSha, files, source: "git-ls-tree" };
}

export async function analyzeGitDelta(
  options: AnalyzeGitDeltaOptions = {},
): Promise<GitDeltaResult> {
  const repoPath = options.repoPath;

  try {
    const headSha =
      options.headSha ??
      runGitOrThrow(["rev-parse", "HEAD"], repoPath, "Resolve HEAD").trim();
    let baseSha = options.baseSha;
    if (!baseSha) {
      baseSha = headHasParent(headSha, repoPath)
        ? runGitOrThrow(["rev-parse", `${headSha}^`], repoPath, "Resolve base").trim()
        : EMPTY_TREE_SHA;
    }

    validateCommits(baseSha, headSha, repoPath);

    const findRenamesArg = options.findRenames
      ? `--find-renames=${typeof options.findRenames === "string" ? options.findRenames : "50%"}`
      : "--find-renames=50%";

    const nameStatus = runGitOrThrow(
      [
        "diff-tree",
        "-r",
        "--name-status",
        "-z",
        findRenamesArg,
        baseSha,
        headSha,
      ],
      repoPath,
      "Resolve changed files",
    );

    const files = parseNameStatus(Buffer.from(nameStatus, "utf8"));

    const numstat = runGitOrThrow(
      ["diff-tree", "-r", "--numstat", "-z", findRenamesArg, baseSha, headSha],
      repoPath,
      "Resolve binary metadata",
    );

    const binaryMap = parseNumstat(Buffer.from(numstat, "utf8"));
    const filesWithBinary = files.map((file) => ({
      ...file,
      isBinary: binaryMap.get(file.path),
    }));

    const allPaths = filesWithBinary.flatMap((f) =>
      f.oldPath ? [f.path, f.oldPath] : [f.path],
    );

    const commits = new CommitFiles(repoPath);
    commits.prefetch([baseSha, headSha], likelyReads(allPaths));

    // A GitLab pipeline can pull in any local file through `include`; follow it at both commits, since
    // dropping an include changes the pipeline as much as adding one (2026-11-05).
    const isCiConfig = ciConfigPredicate([baseSha, headSha].map((sha) =>
      gitlabLocalIncludes((path) => commits.read(sha, path), () => commits.list(sha))));
    const analysis = computeAnalysis(filesWithBinary, isCiConfig);
    const settings: [string, string, string][] = [];
    for (const file of filesWithBinary) {
      if (file.changeType !== "modified" || file.isBinary || posix.basename(file.path) !== "settings.py") continue;
      const before = commits.read(baseSha, file.path);
      const after = commits.read(headSha, file.path);
      if (before !== undefined && after !== undefined) settings.push([file.path, before, after]);
    }
    if (settings.length) analysis.pythonSettingsChanges = changedPythonSettings(settings);
    // #361 is deliberately additive to the normal workflow fallback below. A full test run on a PR
    // cannot prove a schedule-/push-only job or a PR-excluded job will work after merge, so retain a
    // named finding even when #365 can narrow the workflow's test command.
    const touchesGitHubConfig = filesWithBinary.some((file) => {
      const paths = file.oldPath ? [file.path, file.oldPath] : [file.path];
      return paths.some((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path) || /(?:^|\/)action\.ya?ml$/i.test(path));
    });
    if (touchesGitHubConfig) {
      const workflowPaths = commits.list(headSha).filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path));
      commits.prefetch([headSha], workflowPaths);
      const headWorkflows = new Map(workflowPaths
        .flatMap((path) => {
          const text = commits.read(headSha, path);
          return text === undefined ? [] : [[path, text] as const];
        }));
      const ciInspection = inspectCiConfigChanges({
        changes: filesWithBinary,
        read: (sha, path) => commits.read(sha, path),
        baseSha,
        headSha,
        headWorkflows,
      });
      if (ciInspection.findings.length) analysis.ciConfigFindings = ciInspection.findings;
      if (ciInspection.uses.length) analysis.ciUsesReferences = ciInspection.uses;
    }
    // Stage 1B fix (2026-08-21): narrow the path-based dependencyManifestChanged signal to whether a
    // behaviorally-relevant field actually changed - only attempted when the root package.json itself
    // was modified (not added/deleted/renamed, which stay unambiguously true - see
    // hasRelevantPackageJsonChange()'s own doc comment) and only ever narrows true -> false.
    const narrowed = new Set<ChangedFile>();
    const referenceResolvedPaths: string[] = [];
    const changedPackageJson = filesWithBinary.find((f) => f.path === "package.json" && f.changeType === "modified");
    const oldPackageJson = commits.read(baseSha, "package.json");
    const newPackageJson = commits.read(headSha, "package.json");
    const packageChange = changedPackageJson ? packageJsonChangeWithPnpmOverrides(oldPackageJson, newPackageJson) : undefined;
    if (analysis.dependencyManifestChanged && changedPackageJson && packageChange) {
      analysis.dependencyManifestChanged = packageChange.kind === "behavioral" || packageChange.kind === "dependencies";
      if (packageChange.kind === "metadata" || packageChange.kind === "data") narrowed.add(changedPackageJson);
      if (packageChange.kind === "metadata" || packageChange.kind === "data") referenceResolvedPaths.push("package.json");
      if (packageChange.kind === "metadata") analysis.metadataOnlyManifests = ["package.json"];
      if (packageChange.kind === "data" && packageChange.testScriptAddedPaths.length > 0) analysis.testScriptAddedPaths = packageChange.testScriptAddedPaths;
    }
    // #505: only a modified root text lockfile, with no root manifest edit. The Bun reader checks
    // both tracked layouts and all manifests before accepting changes to workspace requests.
    const bunLock = filesWithBinary.find((file) => file.path === "bun.lock" && file.changeType === "modified");
    const otherBunConfiguration = bunLock && allPaths.some((path) => path !== "bun.lock" && !path.endsWith("/package.json") && (
      path === "package.json" || LOCKFILE.test(posix.basename(path))
      || CONFIG_PATTERNS.some((pattern) => pattern.test(path) || pattern.test(posix.basename(path)))
      || isImplicitlyLoadedFile(path)));
    if (bunLock && !otherBunConfiguration) {
      const revision = (sha: string) => ({
        files: workspaceFilesAtSha(sha, repoPath),
        read: (path: string) => commits.read(sha, path),
        prefetch: (paths: string[]) => commits.prefetch([sha], paths),
      });
      const manifests = filesWithBinary.filter((file) => file.path.endsWith("/package.json") || file.oldPath?.endsWith("/package.json"));
      const impact = manifests.every((file) => file.changeType === "modified")
        ? bunLockImpact(revision(baseSha), revision(headSha)) : undefined;
      if (impact) {
        analysis.lockfileChanged = false;
        analysis.dependencyLockfile = "bun.lock";
        analysis.changedDependencies = impact.dependencies;
        analysis.dependencyImporters = impact.declared;
        analysis.workspaceTrees = { moved: impact.trees, inspect: impact.trees };
        // The Bun reader keeps any change connected to an executable on the full-suite path.
        analysis.movedPackages = Object.fromEntries([...impact.trees, ...impact.dependencies].map((name) => [name, { bins: [] }]));
        narrowed.add(bunLock);
        if (manifests.length) {
          analysis.specifiersOnlyManifests = manifests.map((file) => file.path).sort();
          for (const file of manifests) {
            narrowed.add(file);
            referenceResolvedPaths.push(file.path);
          }
        }
      }
    }
    // 2026-10-28: a dependency change is narrowed to the direct dependencies whose installed tree the
    // npm lockfile shows changed (src/repo/npm-lockfile.ts); ImpactAnalyzer selects the tests that
    // import them, or falls back. Both files must agree: a manifest dependency change without a
    // matching lockfile change stays global.
    const changedLockfile = filesWithBinary.find((f) => f.path === "package-lock.json" && f.changeType === "modified");
    // A lockfile change is attributed the same way whether the manifest changed dependencies, only data
    // such as `version` (the root entry mirrors it; 2026-10-29: every release sync fell back on it), or
    // nothing at all. A behavioral manifest change stays global.
    const dependencyEdit = analysis.lockfileChanged && (!packageChange || packageChange.kind !== "behavioral");
    const onlyNpmLock = (analysis.signalPaths?.lockfile ?? []).every((p) => p === "package-lock.json");
    if (dependencyEdit && changedLockfile && onlyNpmLock) {
      const manifests = [oldPackageJson, newPackageJson].map((content) => { try { return JSON.parse(content ?? "") as Record<string, unknown>; } catch { return undefined; } });
      const direct = new Set<string>();
      let modelled = manifests.every((manifest) => manifest && manifest.workspaces === undefined);
      for (const manifest of manifests) {
        for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
          const record = scriptRecord(manifest?.[field]);
          if (!record) { modelled = false; continue; }
          for (const name of Object.keys(record)) direct.add(name);
        }
      }
      const baseLock = modelled ? commits.read(baseSha, "package-lock.json") : undefined;
      const headLock = modelled ? commits.read(headSha, "package-lock.json") : undefined;
      const affected = modelled ? npmLockAffectedDependencies(baseLock, headLock, [...direct]) : undefined;
      if (affected && (packageChange?.changedDependencies ?? []).every((name) => affected.includes(name))) {
        analysis.dependencyManifestChanged = false;
        analysis.lockfileChanged = false;
        analysis.changedDependencies = affected;
        const trees = npmLockChangedTrees(baseLock, headLock);
        if (trees) {
          analysis.npmChangedTrees = trees;
          analysis.movedPackages = npmMovedPackages(baseLock, headLock, trees);
        }
        narrowed.add(changedLockfile);
        if (changedPackageJson) {
          narrowed.add(changedPackageJson);
          if (packageChange!.kind !== "metadata" && !referenceResolvedPaths.includes("package.json")) referenceResolvedPaths.push("package.json");
          if (packageChange!.testScriptAddedPaths.length > 0) analysis.testScriptAddedPaths = packageChange!.testScriptAddedPaths;
          if (packageChange!.specifiersOnly) analysis.packageJsonSpecifiersOnly = true;
        }
      }
    }
    // Yarn does not record the installed hoisting layout. Both helpers validate exact manifest
    // requests and widen meaningful changes to every direct dependency; Berry also proves its linker.
    // Keep this separate from npm's installed-path model and resolve raw lockfile readers downstream.
    const changedYarnLock = filesWithBinary.find((f) => f.path === "yarn.lock" && f.changeType === "modified");
    // Path-level signals only cover some root configurations. Do not let narrowing this root lock
    // hide a simultaneous nested manifest, lockfile or other configuration change.
    const yarnManifests = changedYarnLock ? filesWithBinary.filter((file) =>
      file.path.endsWith("/package.json") || file.oldPath?.endsWith("/package.json")) : [];
    const otherConfiguration = allPaths.some((path) => path !== "yarn.lock" && path !== "package.json" && !path.endsWith("/package.json") && (
      LOCKFILE.test(posix.basename(path))
      || CONFIG_PATTERNS.some((pattern) => pattern.test(path) || pattern.test(posix.basename(path)))
      || isImplicitlyLoadedFile(path)));
    if (dependencyEdit && changedYarnLock && !otherConfiguration && (!analysis.dependencyManifestChanged || changedPackageJson)) {
      const oldYarnLock = commits.read(baseSha, "yarn.lock");
      const newYarnLock = commits.read(headSha, "yarn.lock");
      const berry = /^__metadata:/m.test(oldYarnLock ?? "") && /^__metadata:/m.test(newYarnLock ?? "");
      const before = yarnDirectDependencies(oldPackageJson, berry);
      const after = yarnDirectDependencies(newPackageJson, berry);
      const beforeDirect = before?.direct;
      const afterDirect = after?.direct;
      let unsupportedField = before?.unsupportedField ?? after?.unsupportedField;
      // A second package manager or alternate Yarn install layout is outside this model, even when
      // its configuration did not change in this delta.
      const alternateLayouts = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "bun.lock", "bun.lockb", ".yarnrc", ".pnp.js", ".pnp.cjs", ...(berry ? [".pnp.loader.mjs", ".env.yarn"] : [".yarnrc.yml"])];
      const unsupportedLayout = [baseSha, headSha].some((sha) => {
        const roots = readRootPathsAtSha(sha, repoPath);
        // Either revision can rule out narrowing, including a layout deleted before HEAD.
        // An unavailable or malformed listing cannot prove that these paths are absent.
        return !roots || alternateLayouts.some((path) => roots.has(path))
          || (berry && (!roots.has(".yarnrc.yml") || !berryNodeModulesConfig(commits.read(sha, ".yarnrc.yml"))));
      });
      const berrySetup = !berry || (berryRuntimeConfig(repoPath) && [baseSha, headSha].every((sha) => berrySetupSupported(sha, repoPath, commits)));
      const affected = beforeDirect && afterDirect && !yarnManifests.length && !unsupportedLayout && berrySetup
        ? berry
          ? berryLockAffectedDependencies(oldYarnLock, newYarnLock, beforeDirect, afterDirect, JSON.parse(oldPackageJson!).name, JSON.parse(newPackageJson!).name)
          : yarnLockAffectedDependencies(oldYarnLock, newYarnLock, beforeDirect, afterDirect)
        : undefined;
      const moved = !affected ? undefined : berry
        ? berryMovedPackages(oldYarnLock, newYarnLock, beforeDirect!, afterDirect!, JSON.parse(oldPackageJson!).name, JSON.parse(newPackageJson!).name)
        : yarnMovedPackages(oldYarnLock, newYarnLock, [...Object.keys(beforeDirect!), ...Object.keys(afterDirect!)]);
      if (affected && moved && (packageChange?.changedDependencies ?? []).every((name) => affected.includes(name))) {
        analysis.dependencyManifestChanged = false;
        analysis.lockfileChanged = false;
        analysis.changedDependencies = affected;
        analysis.dependencyLockfile = "yarn.lock";
        analysis.movedPackages = moved;
        narrowed.add(changedYarnLock);
        if (changedPackageJson) {
          narrowed.add(changedPackageJson);
          if (packageChange!.kind !== "metadata" && !referenceResolvedPaths.includes("package.json")) referenceResolvedPaths.push("package.json");
          if (packageChange!.testScriptAddedPaths.length > 0) analysis.testScriptAddedPaths = packageChange!.testScriptAddedPaths;
          if (packageChange!.specifiersOnly) analysis.packageJsonSpecifiersOnly = true;
        }
      } else if (!beforeDirect && !unsupportedLayout && berrySetup && oldPackageJson && oldPackageJson === newPackageJson
        && !allPaths.includes("package.json") && oldYarnLock && newYarnLock) {
        const root = before ?? yarnDirectDependencies(oldPackageJson, berry, true);
        unsupportedField ??= root?.unsupportedField;
        const impact = root?.direct && yarnWorkspaceChange(baseSha, headSha, repoPath, commits, oldPackageJson, root.direct, oldYarnLock, newYarnLock, berry, yarnManifests);
        if (impact) {
          analysis.lockfileChanged = false;
          analysis.changedDependencies = impact.dependencies;
          analysis.dependencyLockfile = "yarn.lock";
          analysis.dependencyImporters = impact.declared;
          analysis.workspaceTrees = { moved: impact.trees, inspect: impact.inspect };
          analysis.movedPackages = impact.movedPackages;
          narrowed.add(changedYarnLock);
          for (const file of yarnManifests) {
            narrowed.add(file);
            referenceResolvedPaths.push(file.path);
          }
          if (yarnManifests.length) analysis.specifiersOnlyManifests = yarnManifests.map((file) => file.path).sort();
        }
      }
      if (analysis.lockfileChanged && !unsupportedLayout && berrySetup && unsupportedField) {
        analysis.unsupportedYarnRootField = unsupportedField;
      }
    }
    // 2026-11-02: pnpm records each snapshot's resolved edges, peers included, so attribution follows
    // the npm model (src/repo/pnpm-lockfile.ts). Single-project lockfiles only; pnpm's own
    // configuration files can change resolution or hoisting without a lockfile difference.
    const changedPnpmLock = filesWithBinary.find((f) => f.path === "pnpm-lock.yaml" && f.changeType === "modified");
    const otherPnpmConfiguration = allPaths.some((path) => path !== "pnpm-lock.yaml" && path !== "package.json" && (
      LOCKFILE.test(posix.basename(path))
      || /^(?:\.npmrc|pnpm-workspace\.yaml|\.pnpmfile\.cjs)$/.test(path)
      || CONFIG_PATTERNS.some((pattern) => pattern.test(path) || pattern.test(posix.basename(path)))
      || isImplicitlyLoadedFile(path)));
    if (dependencyEdit && changedPnpmLock && !otherPnpmConfiguration && (!analysis.dependencyManifestChanged || changedPackageJson)) {
      const manifests = [oldPackageJson, newPackageJson].map((content) => { try { return JSON.parse(content ?? "") as Record<string, unknown>; } catch { return undefined; } });
      const direct = new Set<string>();
      let modelled = manifests.every((manifest) => manifest && manifest.workspaces === undefined
        && (manifest.packageManager === undefined || (typeof manifest.packageManager === "string" && manifest.packageManager.startsWith("pnpm@"))));
      for (const manifest of manifests) {
        for (const field of DEPENDENCY_FIELDS) {
          const record = scriptRecord(manifest?.[field]);
          if (!record) { modelled = false; continue; }
          for (const name of Object.keys(record)) direct.add(name);
        }
      }
      const unsupportedLayout = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"]
        .some((path) => [baseSha, headSha].some((sha) => commits.read(sha, path) !== undefined));
      const oldLock = modelled && !unsupportedLayout ? commits.read(baseSha, "pnpm-lock.yaml") : undefined;
      const newLock = modelled && !unsupportedLayout ? commits.read(headSha, "pnpm-lock.yaml") : undefined;
      const affected = modelled && !unsupportedLayout
        ? pnpmLockAffectedDependencies(oldLock, newLock, [...direct], packageChange?.pnpmOverrides)
        : undefined;
      if (affected && (packageChange?.changedDependencies ?? []).every((name) => affected.includes(name))) {
        analysis.dependencyManifestChanged = false;
        analysis.lockfileChanged = false;
        analysis.changedDependencies = affected;
        analysis.dependencyLockfile = "pnpm-lock.yaml";
        const trees = pnpmChangedTrees(oldLock, newLock);
        if (trees) analysis.pnpmChangedTrees = trees;
        const moved = pnpmMovedPackages(oldLock, newLock);
        if (moved) analysis.movedPackages = moved;
        const removed = pnpmDroppedWithoutBin(oldLock, newLock);
        if (removed?.length) analysis.pnpmDroppedWithoutBin = removed;
        narrowed.add(changedPnpmLock);
        if (changedPackageJson) {
          narrowed.add(changedPackageJson);
          if (packageChange!.kind !== "metadata" && !referenceResolvedPaths.includes("package.json")) referenceResolvedPaths.push("package.json");
          if (packageChange!.testScriptAddedPaths.length > 0) analysis.testScriptAddedPaths = packageChange!.testScriptAddedPaths;
          if (packageChange!.specifiersOnly) analysis.packageJsonSpecifiersOnly = true;
        }
      }
    }
    // 2026-11-27: a pnpm workspace records one importer per workspace package, so every dependency bump
    // in a pnpm monorepo (pnpm-lock.yaml plus the workspace package.json files that asked for it) ran the
    // full suite. Each importer is attributed like the root (pnpmWorkspaceLockImpact). A changed
    // workspace manifest narrows only when its edit is limited to registry requests and data fields,
    // its scripts are unchanged, and no local (`workspace:`, `link:`, `file:`) request changed.
    if (dependencyEdit && changedPnpmLock && !narrowed.has(changedPnpmLock) && (!analysis.dependencyManifestChanged || changedPackageJson)) {
      const oldLock = commits.read(baseSha, "pnpm-lock.yaml");
      const newLock = commits.read(headSha, "pnpm-lock.yaml");
      const dirs = pnpmLockImporters(newLock);
      if (dirs && dirs.length > 1 && JSON.stringify(pnpmLockImporters(oldLock)) === JSON.stringify(dirs)) {
        const manifestPath = (dir: string) => dir === "." ? "package.json" : `${dir}/package.json`;
        const importerManifests = new Set(dirs.map(manifestPath));
        const otherConfiguration = allPaths.some((path) => !importerManifests.has(path) && path !== "pnpm-lock.yaml" && (
          LOCKFILE.test(posix.basename(path))
          || /^(?:\.npmrc|pnpm-workspace\.yaml|\.pnpmfile\.cjs)$/.test(posix.basename(path))
          || CONFIG_PATTERNS.some((pattern) => pattern.test(path) || pattern.test(posix.basename(path)))
          || isImplicitlyLoadedFile(path)));
        const unsupportedLayout = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"]
          .some((path) => [baseSha, headSha].some((sha) => commits.read(sha, path) !== undefined));
        const direct: Record<string, string[]> = {};
        const changedNames = new Set(packageChange?.changedDependencies ?? []);
        const nested: { file: ChangedFile; kind: PackageJsonChange["kind"]; specifiersOnly: boolean }[] = [];
        let modelled = !otherConfiguration && !unsupportedLayout;
        if (modelled) commits.prefetch([baseSha, headSha], dirs.map(manifestPath));
        for (const dir of modelled ? dirs : []) {
          const path = manifestPath(dir);
          const contents = [commits.read(baseSha, path), commits.read(headSha, path)];
          const manifests = contents.map((content) => { try { const json: unknown = JSON.parse(content ?? ""); return json && typeof json === "object" && !Array.isArray(json) ? json as Record<string, unknown> : undefined; } catch { return undefined; } });
          if (manifests.some((manifest) => !manifest)) { modelled = false; break; }
          if (dir === "." && !manifests.every((manifest) => manifest!.workspaces === undefined
            && (manifest!.packageManager === undefined || (typeof manifest!.packageManager === "string" && manifest!.packageManager.startsWith("pnpm@"))))) { modelled = false; break; }
          const names = new Set<string>();
          for (const manifest of manifests) {
            for (const field of DEPENDENCY_FIELDS) {
              const record = scriptRecord(manifest![field]);
              if (!record) modelled = false;
              for (const name of Object.keys(record ?? {})) names.add(name);
            }
          }
          direct[dir] = [...names].sort();
          const file = dir === "." ? undefined : filesWithBinary.find((f) => f.path === path || f.oldPath === path);
          if (!modelled || !file) continue;
          const change = file.changeType === "modified" ? packageJsonChange(contents[0], contents[1]) : undefined;
          const localChanged = change?.changedDependencies.some((name) => manifests.some((manifest) =>
            [...DEPENDENCY_FIELDS].some((field) => /^(?:workspace|link|file|portal):/.test(scriptRecord(manifest![field])?.[name] ?? ""))));
          if (!change || change.kind === "behavioral" || localChanged
            || JSON.stringify(parsePackageScripts(contents[0])) !== JSON.stringify(parsePackageScripts(contents[1]))) { modelled = false; break; }
          for (const name of change.changedDependencies) changedNames.add(name);
          nested.push({ file, kind: change.kind, specifiersOnly: change.kind === "dependencies" && change.specifiersOnly === true });
        }
        const impact = modelled ? pnpmWorkspaceLockImpact(oldLock, newLock, direct, packageChange?.pnpmOverrides) : undefined;
        if (impact && [...changedNames].every((name) => impact.dependencies.includes(name))) {
          analysis.dependencyManifestChanged = false;
          analysis.lockfileChanged = false;
          analysis.changedDependencies = impact.dependencies;
          analysis.dependencyLockfile = "pnpm-lock.yaml";
          analysis.dependencyImporters = impact.declared;
          const trees = pnpmChangedTrees(oldLock, newLock);
          if (trees) analysis.pnpmChangedTrees = trees;
          const moved = pnpmMovedPackages(oldLock, newLock);
          if (moved) analysis.movedPackages = moved;
          const removed = pnpmDroppedWithoutBin(oldLock, newLock);
          if (removed?.length) analysis.pnpmDroppedWithoutBin = removed;
          narrowed.add(changedPnpmLock);
          if (changedPackageJson) {
            narrowed.add(changedPackageJson);
            if (packageChange!.kind !== "metadata" && !referenceResolvedPaths.includes("package.json")) referenceResolvedPaths.push("package.json");
            if (packageChange!.testScriptAddedPaths.length > 0) analysis.testScriptAddedPaths = packageChange!.testScriptAddedPaths;
            if (packageChange!.specifiersOnly) analysis.packageJsonSpecifiersOnly = true;
          }
          // Whoever reads a workspace manifest is still selected, as for the root's. An edit limited to
          // requests the lockfile change accounts for needs no reader (specifiersOnlyManifests).
          const specifiersOnly = new Set(analysis.specifiersOnlyManifests ?? []);
          for (const { file, kind, specifiersOnly: requestsOnly } of nested) {
            narrowed.add(file);
            if (kind !== "metadata" && !referenceResolvedPaths.includes(file.path)) referenceResolvedPaths.push(file.path);
            if (requestsOnly) specifiersOnly.add(file.path);
          }
          if (specifiersOnly.size > 0) analysis.specifiersOnlyManifests = [...specifiersOnly].sort();
        }
      }
    }
    // 2026-11-05: without a committed lockfile every install resolves each request afresh, so an edit
    // limited to dependency requests reaches only the packages whose request changed and what they
    // install; importers of those packages are selected like a lockfile-attributed change. LobeHub ignores
    // pnpm-lock.yaml, and each of its workspace dependency bumps ran the full suite. A lockfile that governs
    // any changed manifest, a local (`workspace:`, `link:`, `file:`) request, a scripts edit, any other
    // behavioral field, or a package-manager configuration change keeps the global signal.
    const manifests = filesWithBinary.filter((f) => f.changeType === "modified" && posix.basename(f.path) === "package.json" && !f.path.split("/").includes("node_modules"));
    const managerConfiguration = allPaths.some((path) => posix.basename(path) !== "package.json"
      && (LOCKFILE.test(posix.basename(path)) || /^(?:\.npmrc|\.yarnrc(?:\.yml)?|pnpm-workspace\.yaml|\.pnpmfile\.cjs|bunfig\.toml)$/.test(posix.basename(path))));
    if (manifests.length > 0 && !manifests.some((f) => narrowed.has(f)) && !analysis.lockfileChanged && !managerConfiguration) {
      const lockfileGoverns = (path: string) => {
        for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
          const prefix = dir === "." ? "" : `${dir}/`;
          if (LOCKFILE_NAMES.some((name) => [baseSha, headSha].some((sha) => commits.read(sha, prefix + name) !== undefined))) return true;
          if (dir === ".") return false;
        }
      };
      const edits = manifests.map((file) => {
        const before = commits.read(baseSha, file.path);
        const after = commits.read(headSha, file.path);
        const change = packageJsonChange(before, after);
        const localChanged = change.changedDependencies.some((name) => [before, after].some((content) => {
          try {
            const json = JSON.parse(content ?? "") as Record<string, unknown>;
            return [...DEPENDENCY_FIELDS].some((field) => /^(?:workspace|link|file|portal):/.test(scriptRecord(json[field])?.[name] ?? ""));
          } catch { return true; }
        }));
        const eligible = change.kind !== "behavioral" && !localChanged
          && JSON.stringify(parsePackageScripts(before)) === JSON.stringify(parsePackageScripts(after));
        return { file, change, eligible };
      });
      if (edits.some((edit) => edit.change.kind === "dependencies") && edits.every((edit) => edit.eligible) && !manifests.some((f) => lockfileGoverns(f.path))) {
        const names = new Set(analysis.changedDependencies ?? []);
        const specifiersOnly: string[] = [];
        for (const { file, change } of edits) {
          for (const name of change.changedDependencies) names.add(name);
          narrowed.add(file);
          if (change.kind !== "metadata" && !referenceResolvedPaths.includes(file.path)) referenceResolvedPaths.push(file.path);
          if (change.kind === "dependencies" && change.specifiersOnly) specifiersOnly.push(file.path);
          if (file.path === "package.json" && change.testScriptAddedPaths.length > 0) analysis.testScriptAddedPaths = change.testScriptAddedPaths;
        }
        analysis.dependencyManifestChanged = false;
        analysis.changedDependencies = [...names].sort();
        if (specifiersOnly.includes("package.json")) analysis.packageJsonSpecifiersOnly = true;
        if (specifiersOnly.length > 0) analysis.specifiersOnlyManifests = specifiersOnly.sort();
      }
    }
    // A package below the root with its own package-lock.json installs its own node_modules, so what its
    // manifest and lockfile change reaches only the code that loads those packages. DiffCI's own releases
    // bump one pin and the version there, and each ran the full suite (2026-12-29). Narrowed only when no
    // other install in the same change is involved and no enclosing package installs for it.
    const nestedDirs = [...new Set(allPaths.filter((path) => /\/(?:package|package-lock)\.json$/.test(path) && !path.split("/").includes("node_modules")).map((path) => posix.dirname(path)))].sort();
    if (nestedDirs.length > 0 && analysis.changedDependencies === undefined && !analysis.lockfileChanged && !analysis.dependencyManifestChanged) {
      const nested = nestedDirs.map((dir) => nestedNpmChange(dir, filesWithBinary, baseSha, headSha, commits));
      const modelled = nested.filter((change) => change !== undefined);
      if (modelled.length > 0) {
        analysis.nestedNpmPackages = Object.fromEntries(modelled.map((change) => [change.dir, { declared: change.declared, moved: change.moved }]));
        analysis.changedDependencies = [...new Set(modelled.flatMap((change) => change.dependencies))].sort();
        analysis.dependencyImporters = Object.fromEntries(modelled.map((change) => [change.dir, change.declared]));
        const moved: NonNullable<GitDeltaAnalysis["movedPackages"]> = {};
        for (const change of modelled) {
          for (const [name, tree] of Object.entries(change.movedPackages)) {
            moved[name] = { bins: [...new Set([...(moved[name]?.bins ?? []), ...(tree.bins ?? [])])].sort() };
          }
          // A workflow names the lockfile to install from it or to key a cache, which the dependencies cover.
          referenceResolvedPaths.push(`${change.dir}/package-lock.json`);
          // Whoever reads the manifest is still selected. An edit limited to requests needs no reader.
          if (change.manifestKind !== "dependencies") continue;
          referenceResolvedPaths.push(`${change.dir}/package.json`);
          if (change.specifiersOnly) analysis.specifiersOnlyManifests = [...(analysis.specifiersOnlyManifests ?? []), `${change.dir}/package.json`].sort();
        }
        analysis.movedPackages = moved;
      }
    }
    // 2026-11-03: a workspace package's package.json used to be an unknown file and a full run. One whose
    // edit is limited to metadata and data fields (a release bumping `version`) cannot change how tests
    // run, so its readers are resolved like the root's. A script edit stays unknown: the root's test
    // command can run a workspace script by any name, so the package's own test closure does not bound it.
    for (const file of filesWithBinary) {
      if (file.changeType !== "modified" || !file.path.endsWith("/package.json") || file.path.split("/").includes("node_modules")) continue;
      const before = commits.read(baseSha, file.path);
      const after = commits.read(headSha, file.path);
      const change = packageJsonChange(before, after);
      const remap = change.kind === "behavioral" ? exportsRemapTargets(before, after) : undefined;
      if (remap) {
        // Readers of the file are resolved like a data edit, and ImpactAnalyzer treats each target as changed.
        const dir = posix.dirname(file.path);
        (analysis.exportsRemaps ??= {})[file.path] = { targets: remap.targets.map((target) => posix.normalize(posix.join(dir, target))), dataChanged: remap.dataChanged };
        referenceResolvedPaths.push(file.path);
        continue;
      }
      if (change.kind !== "metadata" && change.kind !== "data") continue;
      if (JSON.stringify(parsePackageScripts(before)) !== JSON.stringify(parsePackageScripts(after))) continue;
      referenceResolvedPaths.push(file.path);
      if (change.kind === "metadata") (analysis.metadataOnlyManifests ??= []).push(file.path);
    }
    for (const file of filesWithBinary) {
      if (file.changeType !== "modified" || !/(?:^|\/)deno\.jsonc?$/.test(file.path)) continue;
      if (denoConfigVersionOnly(file.path, commits.read(baseSha, file.path), commits.read(headSha, file.path))) (analysis.denoVersionOnlyConfigs ??= []).push(file.path);
    }
    // A workflow that cannot run tests (deploy, publish, scan) cannot change a test outcome. A small,
    // statically understood test job is narrower too: only that job's test command has to run. Both
    // revisions are inspected, since removing a test step changes CI just as much as adding one.
    if (analysis.workflowChanged) {
      const headScripts = scriptRecord(parsePackageScripts(commits.read(headSha, "package.json"))) ?? {};
      const baseScripts = scriptRecord(parsePackageScripts(commits.read(baseSha, "package.json"))) ?? {};
      // A step can run a script of another package (`working-directory: web`, `npm run build -w web`).
      const [basePackages, headPackages] = [baseSha, headSha].map((sha) => nestedPackageScripts(() => commits.list(sha), (paths) => {
        commits.prefetch([sha], paths);
        return paths.map((path) => commits.read(sha, path));
      }));
      for (const file of filesWithBinary) {
        const sides = file.oldPath ? [file.path, file.oldPath] : [file.path];
        if (!sides.every((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p))) continue;
        const before = file.changeType === "added" ? undefined : commits.read(baseSha, file.oldPath ?? file.path);
        const after = file.changeType === "deleted" ? undefined : commits.read(headSha, file.path);
        const unreadable = (file.changeType !== "added" && before === undefined) || (file.changeType !== "deleted" && after === undefined);
        const change = unreadable
          ? { kind: "unknown" as const, reason: "could not be read" }
          : classifyWorkflowChange(before, after, baseScripts, headScripts, basePackages, headPackages);
        if (change.kind === "unknown") {
          const job = change.job ? ` job ${change.job}` : "";
          (analysis.workflowFallbackReasons ??= []).push(`CI workflow ${file.path}${job} is not safely understood (${change.reason}); full validation required`);
          continue;
        }
        narrowed.add(file);
        referenceResolvedPaths.push(file.path);
        if (change.kind === "test-jobs") {
          (analysis.workflowTestCommands ??= []).push(...change.jobs.map(({ job, command }) => ({ workflow: file.path, job, command })));
        }
      }
    }
    // Issue #350: a root Vitest config edit that only swaps built-in reporters or raises `testTimeout`
    // cannot change which tests are collected. Everything else in the file must be token-identical.
    for (const file of filesWithBinary) {
      if (file.changeType !== "modified" || !/^vitest\.config\.[cm]?[jt]s$/.test(file.path)) continue;
      if (!vitestConfigIsSelectionNeutral(file.path, commits.read(baseSha, file.path), commits.read(headSha, file.path))) continue;
      narrowed.add(file);
      referenceResolvedPaths.push(file.path);
      (analysis.selectionNeutralPaths ??= []).push(file.path);
    }
    // #445: a root Cargo.lock change, alone or with a root Cargo.toml edit that only moves dependency pins,
    // reaches only the local crates whose resolved closure it changed (src/repo/cargo-lockfile.ts).
    // ImpactAnalyzer routes them through the Rust graph; without this field both files keep the full suite.
    const changedCargoLock = filesWithBinary.find((f) => f.path === "Cargo.lock" && f.changeType === "modified");
    if (changedCargoLock) {
      const rootManifest = filesWithBinary.find((f) => f.path === "Cargo.toml" || f.oldPath === "Cargo.toml");
      const pinsOnly = rootManifest?.changeType === "modified" && rootManifest.path === "Cargo.toml"
        && cargoManifestPinsOnly(commits.read(baseSha, "Cargo.toml"), commits.read(headSha, "Cargo.toml"));
      if (!rootManifest || pinsOnly) {
        const changed = cargoLockChangedPackages(commits.read(baseSha, "Cargo.lock"), commits.read(headSha, "Cargo.lock"));
        if (changed) {
          analysis.cargoLockChangedPackages = changed;
          if (pinsOnly) analysis.cargoManifestPinsOnly = true;
        }
      }
    }
    if (filesWithBinary.some(file => file.path === "go.mod" && file.changeType === "modified")
      && filesWithBinary.filter(file => file.path === "go.sum" || file.oldPath === "go.sum").every(file => file.path === "go.sum" && file.changeType === "modified")) {
      const inventories = [commits.list(baseSha), commits.list(headSha)];
      if (inventories.every(files => files.includes("go.mod") && !files.includes("go.work") && !files.some(path => path.endsWith("/go.mod") && !isGoDiscoveryIgnoredPath(path)))) {
        const change = goModuleChange(repoPath ?? process.cwd(), commits.read(baseSha, "go.mod"), commits.read(headSha, "go.mod"), commits.read(baseSha, "go.sum"), commits.read(headSha, "go.sum"));
        if (change && "baseMetadataMissing" in change) analysis.goBaseModuleMetadataMissing = true;
        else analysis.goModuleChange = change;
      }
    }
    if (narrowed.size > 0) {
      // Do not let the generic path rules undo the content-level narrowing. Other changes in the same
      // delta must still force full validation.
      const remaining = computeAnalysis(filesWithBinary.filter((f) => !narrowed.has(f)), isCiConfig);
      analysis.configChanged = remaining.configChanged;
      analysis.workflowChanged = remaining.workflowChanged;
      analysis.signalPaths = { ...analysis.signalPaths, config: remaining.signalPaths?.config, workflow: remaining.signalPaths?.workflow,
        ...(analysis.dependencyManifestChanged ? {} : { dependencyManifest: [] }),
        ...(analysis.lockfileChanged ? {} : { lockfile: [] }) };
    }
    if (analysis.workflowTestCommands?.length) {
      analysis.workflowTestCommands = Array.from(new Map(analysis.workflowTestCommands.map((entry) => [`${entry.workflow}\0${entry.job}\0${entry.command}`, entry])).values())
        .sort((left, right) => `${left.workflow}\0${left.job}\0${left.command}`.localeCompare(`${right.workflow}\0${right.job}\0${right.command}`));
    }
    if (analysis.workflowFallbackReasons?.length) analysis.workflowFallbackReasons = [...new Set(analysis.workflowFallbackReasons)].sort();
    if (referenceResolvedPaths.length > 0) analysis.referenceResolvedPaths = referenceResolvedPaths.sort();

    const delta: GitDelta = {
      baseSha,
      headSha,
      files: filesWithBinary,
      directories: normalizeDirectories(allPaths),
      summary: summarize(filesWithBinary),
      analysis,
    };

    return { success: true, delta, inventory: readRepositoryInventory(headSha, repoPath) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      error: message,
    };
  }
}

export function gitDeltaToJson(delta: GitDelta): string {
  return JSON.stringify(
    delta,
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}

export { GitDiffError };

export function isAllZeroSha(sha: string | undefined): boolean {
  return typeof sha === "string" && /^0+$/.test(sha);
}

export interface CommitPair {
  baseSha: string;
  headSha: string;
  emptyBase: boolean;
  firstParent: boolean;
}

export function findRecentNonEmptyCommitPair(
  repoPath?: string,
  maxWalk: number = 32,
): CommitPair | undefined {
  const head = runGitOrThrow(["rev-parse", "HEAD"], repoPath, "Resolve HEAD").trim();
  const candidates = runGitOrThrow(["rev-list", "--first-parent", "-n", String(maxWalk + 1), head], repoPath, "List first-parent commits").trim().split("\n");

  for (let i = 0; i < candidates.length - 1; i++) {
    const headSha = candidates[i]!;
    const baseSha = candidates[i + 1]!;
    const diffFiles = runGit(["diff-tree", "--no-commit-id", "--name-only", "-r", baseSha, headSha], repoPath);
    if (diffFiles.status === 0 && diffFiles.stdout.trim().length > 0) {
      return { baseSha, headSha, emptyBase: false, firstParent: true };
    }
  }

  if (candidates.length > 0) {
    return { baseSha: EMPTY_TREE_SHA, headSha: candidates[0]!, emptyBase: true, firstParent: true };
  }

  return undefined;
}
