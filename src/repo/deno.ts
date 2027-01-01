// SPDX-License-Identifier: MIT
/**
 * Deno projects (DiffCI/core#589): a root `deno.json` or `deno.jsonc` without a `package.json`.
 *
 * The sources are ordinary TypeScript, so the JS/TS graph is reused. This file supplies what differs: which
 * files Deno collects as tests, how it resolves a specifier (import maps, workspace members, exact file
 * names), and how the repository's own test task runs them. Everything is read statically: DiffCI never runs
 * Deno and never fetches a remote module.
 *
 * The collection rules follow Deno's own source (cli/tools/test/mod.rs, libs/config/glob, libs/config/workspace;
 * read 2027-01-01 at denoland/deno c47fc1c), because the documentation leaves several open: `.cjs` and `.cts`
 * tests are collected, a path named in `test.include` is a test whatever its name, member settings are combined
 * with the root's, and `--ignore` replaces the configured excludes instead of adding to them.
 *
 * What cannot be read becomes a blocker, which is a reason to run the full suite.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { gitIgnoreMatcher } from "./gitignore.js";

const CONFIG_NAMES = ["deno.json", "deno.jsonc"] as const;
const EXTENSION = "(?:[cm]?[jt]s|[jt]sx)";
const SCRIPT_FILE = new RegExp(`\\.${EXTENSION}$`, "i");
/** Names `deno test` collects by default, as the source of a regular expression over `/`-prefixed paths. */
const DEFAULT_TEST_NAME = `/(?:(?:[^/]*[._])?test|(?:.*/)?__tests__/.*)\\.${EXTENSION}$`;
/** The same names as globs, for the profile's `testPatterns`. */
export const DENO_TEST_GLOBS: readonly string[] = [
  "**/*_test.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  "**/*.test.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  "**/test.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  "**/__tests__/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
];
/** Directories whose configuration files describe fixtures, not projects of this repository. */
const FIXTURE = /(?:^|\/)(?:(?:__)?(?:test-?)?fixtures?(?:__|[_-][\w-]+)?|testdata|test_data|__snapshots__)\//i;

export interface DenoTestCommand {
  /** Flags of the repository's own `deno test`, in order, without its file operands. */
  flags: string[];
  env?: Record<string, string>;
  /** Files, directories or globs the task names; they replace `test.include`. */
  operands: string[];
  /** `--ignore` values; they replace every configured exclude. */
  ignores: string[];
  importMap?: string;
  /** Local modules `--preload`, `--import` or `--require` loads before every test. */
  preloads: string[];
}

/** What the analysis keeps about a Deno project (RepositoryProfile.denoProject). */
export interface DenoProjectProfile {
  config: string;
  /** Whether the configuration has a `test` task, which is then the full test command. */
  testTask: boolean;
  /** Workspace member directories, repository-relative. */
  members: string[];
  command?: DenoTestCommand;
  /** Reasons the whole suite must run. */
  blockers: string[];
  /** The same, confined to changes that reach a directory. */
  directoryBlockers: { directory: string; reason: string }[];
  /** Files that decide how every module resolves or every test runs; a change to one runs the full suite. */
  globalFiles: string[];
  /** Local files every test under `directory` loads or is type-checked with. */
  setupFiles: { directory: string; path: string }[];
}

export interface DenoProject {
  profile: DenoProjectProfile;
  /** Source files, repository-relative. */
  sources: string[];
  testFiles: string[];
  testPatterns: string[];
  /** Regular expressions over `/`-prefixed paths: a match is not a test `deno test` would collect. */
  ignoreRegexes: string[];
  resolve(specifier: string, importer: string): DenoResolution;
}

export type DenoResolution =
  | { kind: "local"; path: string }
  | { kind: "external" }
  /** Not a Deno matter: a bare Node built-in name. */
  | { kind: "unmapped" }
  | { kind: "unresolved"; reason: string };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

function parseJsonc(path: string, text: string): Json | undefined {
  const { config, error } = ts.parseConfigFileTextToJson(path, text);
  return error || !isObject(config) ? undefined : config;
}

function readJsonc(path: string): Json | undefined {
  try { return parseJsonc(path, readFileSync(path, "utf8")); } catch { return undefined; }
}

/** The configuration file of a directory: Deno reads `deno.json` before `deno.jsonc`. */
function configIn(repoPath: string, directory: string): string | undefined {
  return CONFIG_NAMES.map((name) => posix.join(directory, name)).find((path) => existsSync(join(repoPath, path)));
}

/** `path` joined to a repository-relative directory; undefined when it leaves the repository. "" is the root. */
function within(directory: string, path: string): string | undefined {
  const joined = posix.normalize(posix.join(directory || ".", path.replace(/\\/g, "/"))).replace(/\/+$/, "");
  return joined === ".." || joined.startsWith("../") || posix.isAbsolute(joined) ? undefined : joined === "." ? "" : joined;
}

const isUnder = (path: string, directory: string): boolean => directory === "" || path === directory || path.startsWith(`${directory}/`);
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A Deno glob (only `*`, `**` and `?` are special) as a regular-expression source. Like Deno's, a wildcard
 * does not match a leading dot, so a hidden file is never excluded by one. */
function globSource(glob: string): string {
  const segments = glob.split("/");
  return segments.map((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === "**") return last ? "(?:(?!\\.)[^/]+/)*(?!\\.)[^/]+" : "(?:(?!\\.)[^/]+/)*";
    const body = [...segment.replace(/\*+/g, "*")].map((char) => char === "*" ? "[^/]*" : char === "?" ? "[^/]" : escape(char)).join("");
    return `${/^[*?]/.test(segment) ? "(?!\\.)" : ""}${body}${last ? "" : "/"}`;
  }).join("");
}

interface FilePattern { glob: boolean; negated: boolean; /** Repository-relative. */ text: string }

/** One `include`/`exclude` entry or file operand; undefined when DiffCI cannot place it in the repository. */
function filePattern(entry: string, directory: string): FilePattern | undefined {
  const negated = entry.startsWith("!");
  const value = negated ? entry.slice(1) : entry;
  if (!value || /^(?:[a-z]+:|\/|\\)/i.test(value)) return undefined;
  const text = within(directory, value);
  return text === undefined ? undefined : { glob: /[*?]/.test(value), negated, text };
}

/** The literal directory a pattern starts in, which decides which workspace member it applies to. */
function patternBase(pattern: FilePattern): string {
  if (!pattern.glob) return pattern.text;
  const parts = pattern.text.split("/");
  return parts.slice(0, parts.findIndex((part) => /[*?]/.test(part))).join("/");
}

/** Matches the pattern itself and, for an exclude, everything below a directory it names. */
const excludeSource = (pattern: FilePattern): string =>
  pattern.text === "" ? "/.*" : `/${pattern.glob ? globSource(pattern.text) : escape(pattern.text)}(?:/.*)?$`;

/** What an include accepts: a glob names the files themselves, a path names a file or the tests below it. */
function includeSource(pattern: FilePattern): string {
  if (pattern.glob) return `/${globSource(pattern.text)}$`;
  const named = `(?=.*${DEFAULT_TEST_NAME})`;
  return pattern.text === "" ? named : `(?:/${escape(pattern.text)}$|(?=/${escape(pattern.text)}/)${named})`;
}

/** Splits a command of plain and simply quoted words; undefined when the shell would do anything more. */
function commandWords(command: string): string[] | undefined {
  const words: string[] = [];
  const pattern = /\s*(?:"([^"$`\\]*)"|'([^']*)'|((?:[^\s"'$`\\|&;<>(){}]|=(?:"[^"$`\\]*"|'[^']*'))+))(?=\s|$)/y;
  const text = command.trimEnd();
  while (pattern.lastIndex < text.length) {
    const match = pattern.exec(text);
    if (!match) return undefined;
    words.push(match[1] ?? match[2] ?? match[3]!.replace(/=(["'])(.*)\1/g, "=$2"));
  }
  return words.length ? words : undefined;
}

/** Flags that keep their meaning when the files change. A value must be written with `=`, as Deno requires. */
const KEPT_FLAGS = new Set([
  "--allow-all", "--allow-read", "--allow-write", "--allow-net", "--allow-env", "--allow-run", "--allow-sys", "--allow-ffi",
  "--allow-import", "--allow-hrtime", "--allow-scripts", "--deny-read", "--deny-write", "--deny-net", "--deny-env", "--deny-run",
  "--deny-sys", "--deny-ffi", "--deny-import", "--ignore-read", "--ignore-env", "--permission-set", "--no-prompt", "--unstable",
  "--cached-only", "--check", "--no-check", "--clean", "--coverage", "--coverage-raw-data-only", "--fail-fast", "--frozen",
  "--frozen-lockfile", "--hide-stacktraces", "--junit-path", "--lock", "--no-lock", "--no-npm", "--no-remote", "--no-clear-screen",
  "--node-modules-dir", "--node-modules-linker", "--parallel", "--permit-no-files", "--quiet", "--reload", "--reporter", "--sanitize-ops",
  "--sanitize-resources", "--seed", "--shuffle", "--trace-leaks", "--trace-ops", "--unsafely-ignore-certificate-errors", "--v8-flags",
  "--vendor", "--env-file", "--env", "--repeats", "--retry", "--min-dep-age", "--minimum-dependency-age", "--location", "--cert",
  "--conditions", "--log-level", "--strace-ops",
]);
/** Kept flags whose value may be the next word. */
const SPACED_VALUE_FLAGS = new Set(["--cert", "--location", "--reporter", "--seed", "--log-level", "--conditions", "--repeats", "--retry", "-L"]);
const PRELOAD_FLAGS = new Set(["--preload", "--import", "--require"]);
/** Flags that change what the run covers, so files DiffCI selected would not be the same check. */
const REFUSED_FLAGS: Record<string, string> = {
  "--doc": "it runs documentation tests (--doc), which the dependency graph does not model",
  "--no-run": "it does not run the tests (--no-run)",
  "--watch": "it watches for changes", "--watch-hmr": "it watches for changes", "--watch-exclude": "it watches for changes",
  "--changed": "it selects tests itself (--changed)", "--related": "it selects tests itself (--related)", "--shard": "it runs one shard of the suite",
  "--coverage-threshold": "its coverage threshold applies to the whole suite",
  "--config": "it names its own configuration (--config)", "-c": "it names its own configuration (-c)", "--no-config": "it ignores the configuration (--no-config)",
};

/** One `deno test ...` command, or why DiffCI cannot repeat it for selected files. */
export function readDenoTestCommand(script: string): DenoTestCommand | { refusal: string } {
  const words = commandWords(script);
  if (!words) return { refusal: "it uses shell syntax DiffCI cannot repeat for selected files" };
  const env: Record<string, string> = {};
  while (/^[A-Za-z_]\w*=/.test(words[0] ?? "")) {
    const at = words[0]!.indexOf("=");
    env[words[0]!.slice(0, at)] = words.shift()!.slice(at + 1);
  }
  if (words.shift() !== "deno" || words.shift() !== "test") return { refusal: "it is not a plain deno test command" };
  const command: DenoTestCommand = { flags: [], ...(Object.keys(env).length ? { env } : {}), operands: [], ignores: [], preloads: [] };
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (!word.startsWith("-")) { command.operands.push(word); continue; }
    const at = word.indexOf("=");
    const flag = at < 0 ? word : word.slice(0, at);
    const value = at < 0 ? undefined : word.slice(at + 1);
    if (Object.hasOwn(REFUSED_FLAGS, flag)) return { refusal: REFUSED_FLAGS[flag]! };
    if (flag === "--") return { refusal: "it passes arguments to the test files" };
    if (flag === "--ignore") {
      if (!value) return { refusal: "its --ignore has no value" };
      command.ignores.push(...value.split(",").filter(Boolean));
      command.flags.push(word);
    } else if (flag === "--filter" || flag === "--import-map" || PRELOAD_FLAGS.has(flag)) {
      const given = value ?? words[++index];
      if (!given) return { refusal: `its ${flag} has no value` };
      if (flag === "--import-map") command.importMap = given;
      if (PRELOAD_FLAGS.has(flag)) command.preloads.push(...given.split(","));
      command.flags.push(...(value === undefined ? [word, given] : [word]));
    } else if (/^--unstable-[\w-]+$/.test(word) || KEPT_FLAGS.has(flag) || /^-[ARWNESPIqrL]+$/.test(flag)) {
      command.flags.push(word);
      if (value === undefined && SPACED_VALUE_FLAGS.has(flag)) {
        const given = words[++index];
        if (!given) return { refusal: `its ${flag} has no value` };
        command.flags.push(given);
      }
    } else return { refusal: `it uses ${flag}, which DiffCI does not know` };
  }
  return command;
}

/** The repository's `test` task as one `deno test` command, following `deno task <name>` to another task. */
function testTask(config: Json, path: string): DenoTestCommand | { refusal: string } {
  const tasks = isObject(config.tasks) ? config.tasks : {};
  const seen = new Set<string>();
  for (let name = "test"; ;) {
    const refuse = (reason: string) => ({ refusal: `The ${name} task in ${path} cannot be narrowed: ${reason}` });
    if (seen.has(name)) return refuse("it calls itself");
    seen.add(name);
    const task = tasks[name];
    if (task === undefined) return { refusal: name === "test" ? `${path} has no test task, so DiffCI does not know which permissions and flags the tests need` : `The ${name} task the test task calls is not in ${path}` };
    if (isObject(task) && Array.isArray(task.dependencies) && task.dependencies.length) return refuse("it depends on other tasks");
    const script = isObject(task) ? task.command : task;
    if (typeof script !== "string" || !script.trim()) return refuse("it has no command");
    const called = /^\s*deno\s+task\s+([A-Za-z][\w:-]*)\s*$/.exec(script)?.[1];
    if (called) { name = called; continue; }
    const command = readDenoTestCommand(script);
    return "refusal" in command ? refuse(command.refusal) : command;
  }
}

/** Whether a configuration says `deno test` is run: a task that calls it, or test settings. */
function declaresDenoTests(config: Json): boolean {
  if (config.test !== undefined) return true;
  const tasks = isObject(config.tasks) ? Object.values(config.tasks) : [];
  return tasks.some((task) => /\bdeno\s+test\b/.test(String(isObject(task) ? task.command : task)));
}

/**
 * Why a repository with a `package.json` and a `deno.json` that declares Deno tests runs the full suite: a file
 * can belong to either runner, and DiffCI does not decide which (#589). A `deno.json` without tests, kept for
 * publishing to JSR or for formatting, leaves a Node repository as it is.
 */
export function mixedDenoReason(repoPath: string): string | undefined {
  const config = configIn(repoPath, "");
  if (!config || !existsSync(join(repoPath, "package.json"))) return undefined;
  const json = readJsonc(join(repoPath, config));
  const unreadable = () => { try { return /\bdeno\s+test\b/.test(readFileSync(join(repoPath, config), "utf8")); } catch { return true; } };
  return (json ? declaresDenoTests(json) : unreadable())
    ? `The repository has both package.json and ${config} with Deno tests, and a file can belong to either runner; full validation required` : undefined;
}

interface ImportMap { imports: [string, string | undefined][]; scopes: [string, [string, string | undefined][]][] }

// Import maps compare URLs. Repository files get URLs under this root, so keys such as "./" or "/" and relative
// specifiers follow the import map standard without special cases.
const ROOT_URL = "file:///__repository__/";
const fileUrl = (path: string): string => new URL(ROOT_URL + path.replace(/[%?#]/g, encodeURIComponent)).href;
function urlPath(url: string): string | undefined {
  if (!url.startsWith(ROOT_URL)) return undefined;
  try { return decodeURIComponent(url.slice(ROOT_URL.length).replace(/[?#].*$/, "")); } catch { return undefined; }
}
/** An import map key, target or specifier as a URL, or the text itself when it is a bare name. */
function asUrl(text: string, base: string): string {
  if (!/^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(text)) return text;
  try { return new URL(text, base).href; } catch { return text; }
}

/** `expand` adds the `name/` entry Deno derives from `"name": "jsr:..."` in deno.json, but not in a separate map. */
function parseImportMap(json: Json, path: string, expand: boolean): ImportMap {
  const base = fileUrl(path);
  const entries = (value: unknown): [string, string | undefined][] => !isObject(value) ? [] : Object.entries(value).flatMap(([key, target]) => {
    const own: [string, string | undefined] = [asUrl(key, base), typeof target === "string" ? asUrl(target, base) : undefined];
    const derived = expand && typeof target === "string" && /^(?:jsr|npm):/.test(target) && !key.endsWith("/") && !isObject(value[`${key}/`]) && value[`${key}/`] === undefined;
    return derived ? [own, [`${own[0]}/`, `${target}/`] as [string, string]] : [own];
  });
  const scopes = isObject(json.scopes) ? Object.entries(json.scopes).map(([scope, map]): ImportMap["scopes"][number] => [asUrl(scope, base), entries(map)]) : [];
  return { imports: entries(json.imports), scopes };
}

/** The target of `specifier` in one list of entries: `null` when an entry blocks it, undefined without a match. */
function lookUp(entries: readonly [string, string | undefined][], specifier: string): string | null | undefined {
  let best: [string, string | undefined] | undefined;
  for (const entry of entries) {
    if (entry[0] === specifier) return entry[1] ?? null;
    if (entry[0].endsWith("/") && specifier.startsWith(entry[0]) && (!best || entry[0].length > best[0].length)) best = entry;
  }
  return best ? best[1] === undefined ? null : best[1] + specifier.slice(best[0].length) : undefined;
}

interface DenoPackage { directory: string; config: string; json: Json }

/** Reads the Deno project at the repository root, or undefined when there is none or Node shares the root. */
export function readDenoProject(repoPath: string, excludeDirs: readonly string[] = []): DenoProject | undefined {
  const rootConfig = configIn(repoPath, "");
  if (!rootConfig || existsSync(join(repoPath, "package.json"))) return undefined;
  const blockers: string[] = [];
  const directoryBlockers: DenoProjectProfile["directoryBlockers"] = [];
  const unreadable = (path: string) => `${path} could not be read; full validation required`;
  const parsedRoot = readJsonc(join(repoPath, rootConfig));
  if (!parsedRoot) blockers.push(unreadable(rootConfig));
  const root: DenoPackage = { directory: "", config: rootConfig, json: parsedRoot ?? {} };

  // Deno skips only these directories. A file Git ignores (an npm build under `npm/`) is not part of the repository.
  const vendored = root.json.vendor === true;
  const isIgnored = gitIgnoreMatcher((path) => { try { return readFileSync(join(repoPath, path), "utf8"); } catch { return undefined; } });
  const files: string[] = [];
  const walk = (directory: string): void => {
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(join(repoPath, directory), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (excludeDirs.some((excluded) => isUnder(path, excluded)) || isIgnored(path)) continue;
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== ".git" && !(vendored && path === "vendor")) walk(path); }
      else if (entry.isFile()) files.push(path);
    }
  };
  walk("");
  files.sort();
  const sources = files.filter((file) => SCRIPT_FILE.test(file));

  // Workspace members: directories with a configuration, named literally or by glob; `!` leaves one out.
  const members: DenoPackage[] = [];
  const workspace = isObject(root.json.workspace) ? root.json.workspace.members : root.json.workspace;
  if (workspace !== undefined) {
    const patterns = Array.isArray(workspace) ? workspace.map((entry) => typeof entry === "string" ? filePattern(entry, "") : undefined) : [undefined];
    if (patterns.some((pattern) => !pattern)) blockers.push(`The workspace members in ${rootConfig} could not be read; full validation required`);
    const known = patterns.filter((pattern): pattern is FilePattern => pattern !== undefined);
    const candidates = [...new Set(files.filter((file) => /(?:^|\/)(?:deno\.jsonc?|package\.json)$/.test(file)).map((file) => posix.dirname(file)))].filter((directory) => directory !== ".");
    const matches = (directory: string, pattern: FilePattern) => pattern.glob ? new RegExp(`^${globSource(pattern.text)}$`).test(directory) : pattern.text === directory;
    for (const pattern of known) {
      if (!pattern.glob && !pattern.negated && !candidates.includes(pattern.text)) blockers.push(`Workspace member ${pattern.text} has no Deno configuration DiffCI can find; full validation required`);
    }
    for (const directory of candidates.sort()) {
      if (!known.some((pattern) => !pattern.negated && matches(directory, pattern)) || known.some((pattern) => pattern.negated && matches(directory, pattern))) continue;
      const config = configIn(repoPath, directory);
      if (!config) continue; // A package.json member is reported below.
      const json = readJsonc(join(repoPath, config));
      if (!json) blockers.push(unreadable(config));
      members.push({ directory, config, json: json ?? {} });
    }
  }
  const memberDirectories = new Set(members.map((member) => member.directory));
  for (const file of files) {
    const directory = posix.dirname(file);
    if (directory === "." || FIXTURE.test(file)) continue;
    if (/\/package\.json$/.test(file)) {
      directoryBlockers.push({ directory, reason: `${file} makes ${directory} a Node package inside a Deno project, and a file can belong to either runner; full validation required` });
    } else if (/\/deno\.jsonc?$/.test(file) && !memberDirectories.has(directory)) {
      directoryBlockers.push({ directory, reason: `${file} is a separate Deno configuration outside the root workspace; full validation required` });
    }
  }
  /** The workspace member, or root, that owns a path. */
  const byDepth = [...members].sort((a, b) => b.directory.length - a.directory.length);
  const ownerOf = (path: string): DenoPackage => byDepth.find((member) => isUnder(path, member.directory)) ?? root;

  const task = testTask(root.json, rootConfig);
  const command = "refusal" in task ? undefined : task;
  if ("refusal" in task && parsedRoot) blockers.push(`Deno test task: ${task.refusal}; full validation required`);

  // --- Which files `deno test` collects ---------------------------------------------------------------
  const strings = (value: unknown, label: string, directory: string): FilePattern[] => {
    if (value === undefined) return [];
    const patterns = Array.isArray(value) ? value.map((entry) => typeof entry === "string" ? filePattern(entry, directory) : undefined) : [undefined];
    if (patterns.some((pattern) => !pattern)) blockers.push(`Deno setting ${label} could not be read; full validation required`);
    return patterns.filter((pattern): pattern is FilePattern => pattern !== undefined);
  };
  const settings = (item: DenoPackage) => {
    const test = isObject(item.json.test) ? item.json.test : {};
    const label = (name: string) => `${name} in ${item.config}`;
    // `test.files` is the old spelling of the same settings.
    if (test.files !== undefined) blockers.push(`Deno setting ${label("test.files")} is deprecated and not read; full validation required`);
    return {
      include: test.include === undefined ? undefined : strings(test.include, label("test.include"), item.directory),
      // The top-level list comes first because it has lower priority.
      exclude: [...strings(item.json.exclude, label("exclude"), item.directory), ...strings(test.exclude, label("test.exclude"), item.directory)],
    };
  };
  const rootSettings = settings(root);
  const operands = command?.operands.length ? strings(command.operands, `The files named by the test task in ${rootConfig}`, "") : undefined;
  const ignores = command?.ignores.length ? strings(command.ignores, `--ignore in the test task of ${rootConfig}`, "") : undefined;
  const ignoreRegexes: string[] = [];
  const testPatterns = new Set(DENO_TEST_GLOBS);
  for (const item of [root, ...members]) {
    const own = item === root ? { include: undefined, exclude: [] } : settings(item);
    const applies = (pattern: FilePattern) => isUnder(patternBase(pattern), item.directory);
    // Root includes that start inside another member belong to that member.
    const inherited = rootSettings.include?.filter((pattern) => item === root ? ownerOf(patternBase(pattern)) === root : applies(pattern));
    const configured = item === root ? inherited : inherited?.length || own.include ? [...(inherited ?? []), ...(own.include ?? [])] : undefined;
    const include = operands ?? configured;
    const exclude = ignores ?? [...rootSettings.exclude.filter((pattern) => pattern.glob || item === root || applies(pattern)), ...own.exclude];
    // Files of this package: below its directory and not below a nested member's.
    const nested = members.filter((member) => member !== item && isUnder(member.directory, item.directory)).map((member) => `${escape(member.directory)}/`);
    const owned = `^${nested.length ? `(?!/(?:${nested.join("|")}))` : ""}(?=/${item.directory ? `${escape(item.directory)}/` : ""})`;
    const excludes = [...exclude, ...(include ?? []).filter((pattern) => pattern.negated).map((pattern) => ({ ...pattern, negated: false }))];
    excludes.forEach((pattern, index) => {
      if (pattern.negated) return;
      // The last match wins, so a later `!` entry brings files back.
      const restored = excludes.slice(index + 1).filter((later) => later.negated).map(excludeSource);
      ignoreRegexes.push(`${owned}${restored.length ? `(?!${restored.join("|")})` : ""}${excludeSource(pattern)}`);
    });
    if (include) {
      const accepted = include.filter((pattern) => !pattern.negated);
      ignoreRegexes.push(accepted.length ? `${owned}(?!${accepted.map(includeSource).join("|")})` : owned);
      for (const pattern of accepted) {
        // Only script files are tests, whatever a glob matches.
        if (SCRIPT_FILE.test(pattern.text)) testPatterns.add(pattern.text.includes("/") ? pattern.text : `./${pattern.text}`);
        else if (pattern.glob) testPatterns.add(`${pattern.text.replace(/\/\*\*$/, "/**/*")}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}`);
      }
    }
  }
  const vetoes = ignoreRegexes.map((source) => new RegExp(source));
  const isDefaultName = new RegExp(DEFAULT_TEST_NAME, "i");
  const explicit = [...(operands ?? []), ...(rootSettings.include ?? []), ...members.flatMap((member) => settings(member).include ?? [])].filter((pattern) => !pattern.negated).map((pattern) => new RegExp(`^${includeSource(pattern)}`));
  const testFiles = sources.filter((file) => (isDefaultName.test(`/${file}`) || explicit.some((regex) => regex.test(`/${file}`))) && !vetoes.some((veto) => veto.test(`/${file}`)));

  // --- How Deno resolves a specifier -------------------------------------------------------------------
  const globalFiles = new Set<string>([rootConfig, ...members.map((member) => member.config), "deno.json", "deno.jsonc", "deno.lock"]);
  const lock = isObject(root.json.lock) ? root.json.lock.path : root.json.lock;
  if (typeof lock === "string") globalFiles.add(within("", lock) ?? lock);
  const loadMap = (item: DenoPackage): ImportMap => {
    const named = item === root && command?.importMap ? command.importMap : undefined;
    const own = item.json.imports !== undefined || item.json.scopes !== undefined;
    const file = named ?? (own ? undefined : item.json.importMap);
    if (file === undefined) return parseImportMap(item.json, item.config, true);
    const path = typeof file === "string" && !/^[a-z]+:/i.test(file) ? within(item.directory, file) : undefined;
    const json = path ? readJsonc(join(repoPath, path)) : undefined;
    if (path) globalFiles.add(path);
    if (!json) blockers.push(`The import map ${String(file)} named by ${item.config} could not be read; full validation required`);
    return parseImportMap(json ?? {}, path ?? item.config, false);
  };
  const rootMap = loadMap(root);
  // Deno merges the members' maps into the root's as scopes: inside a member its own entries win.
  const scopes = [...rootMap.scopes, ...members.flatMap((member): ImportMap["scopes"] => {
    const map = loadMap(member);
    return [[`${fileUrl(member.directory)}/`, map.imports], ...map.scopes];
  })].sort(([a], [b]) => b.length - a.length);

  // Packages importable by name: the root, the members and linked directories.
  const packages = new Map<string, DenoPackage>();
  const addPackage = (item: DenoPackage) => { if (typeof item.json.name === "string") packages.set(item.json.name, item); };
  const links = root.json.links ?? root.json.patch;
  for (const link of Array.isArray(links) ? links : []) {
    const directory = typeof link === "string" && !/[*?!]/.test(link) ? within("", link) : undefined;
    const config = directory === undefined ? undefined : configIn(repoPath, directory);
    const json = config ? readJsonc(join(repoPath, config)) : undefined;
    if (config && json) addPackage({ directory: directory!, config, json });
    else if (typeof link !== "string" || !link.startsWith("../")) blockers.push(`The linked package ${String(link)} in ${rootConfig} could not be read; full validation required`);
  }
  for (const item of [root, ...members]) addPackage(item);
  const packageExport = (item: DenoPackage, subpath: string): DenoResolution => {
    const exports = item.json.exports;
    const target = typeof exports === "string" ? subpath === "." ? exports : undefined : isObject(exports) ? exports[subpath] : undefined;
    const path = typeof target === "string" ? within(item.directory, target) : undefined;
    return path ? { kind: "local", path } : { kind: "unresolved", reason: `${item.config} has no export ${subpath} DiffCI can read` };
  };
  const packageNamed = (specifier: string): DenoResolution | undefined => {
    for (const [name, item] of packages) {
      if (specifier === name) return packageExport(item, ".");
      if (specifier.startsWith(`${name}/`)) return packageExport(item, `./${specifier.slice(name.length + 1)}`);
    }
    return undefined;
  };

  function resolve(specifier: string, importer: string): DenoResolution {
    const importerUrl = fileUrl(importer);
    const written = asUrl(specifier, importerUrl);
    let target: string | null | undefined;
    for (const [scope, entries] of scopes) {
      if (!(scope === importerUrl || (scope.endsWith("/") && importerUrl.startsWith(scope)))) continue;
      target = lookUp(entries, written);
      if (target !== undefined) break;
    }
    if (target === undefined) target = lookUp(rootMap.imports, written);
    if (target === null) return { kind: "unresolved", reason: "the import map blocks this specifier" };
    const url = target ?? written;
    const path = urlPath(url);
    if (path !== undefined) return { kind: "local", path };
    if (/^jsr:/.test(url)) {
      // `jsr:@scope/name@1/sub`: a workspace member of that name is used instead of the published package.
      const name = /^jsr:\/?(@[^/@]+\/[^/@]+)(?:@[^/]*)?(\/.*)?$/.exec(url);
      return (name && packageNamed(`${name[1]}${name[2] ?? ""}`)) ?? { kind: "external" };
    }
    if (/^(?:npm|node|https?|data|blob):/.test(url)) return { kind: "external" };
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return { kind: "unresolved", reason: "the specifier names a location outside the repository" };
    return packageNamed(url) ?? { kind: "unmapped" };
  }

  // --- Files every test loads or is type-checked with --------------------------------------------------
  const setupFiles: DenoProjectProfile["setupFiles"] = [];
  const addSetup = (directory: string, specifier: string, config: string, required: boolean) => {
    const found = resolve(specifier, config);
    if (found.kind === "local" && existsSync(join(repoPath, found.path))) setupFiles.push({ directory, path: found.path });
    else if (required && found.kind !== "external") blockers.push(`${specifier}, which every test loads, could not be resolved from ${config}; full validation required`);
  };
  for (const preload of command?.preloads ?? []) addSetup("", /^(?:\.{0,2}\/|[a-z]+:)/i.test(preload) ? preload : `./${preload}`, rootConfig, true);
  for (const item of [root, ...members]) {
    const options = isObject(item.json.compilerOptions) ? item.json.compilerOptions : {};
    for (const type of Array.isArray(options.types) ? options.types : []) if (typeof type === "string") addSetup(item.directory, type, item.config, /^\.{0,2}\//.test(type));
    if (typeof options.jsxImportSource === "string") for (const entry of ["jsx-runtime", "jsx-dev-runtime"]) addSetup(item.directory, `${options.jsxImportSource}/${entry}`, item.config, false);
  }

  return {
    profile: { config: rootConfig, testTask: isObject(root.json.tasks) && root.json.tasks.test !== undefined, members: [...memberDirectories].sort(), ...(command ? { command } : {}), blockers: [...new Set(blockers)], directoryBlockers, globalFiles: [...globalFiles].sort(), setupFiles },
    sources, testFiles, testPatterns: [...testPatterns], ignoreRegexes, resolve,
  };
}

/** Whether a change to `path` can alter how any Deno module resolves or any test runs. */
export function isDenoGlobalFile(project: DenoProjectProfile, path: string): boolean {
  return project.globalFiles.includes(path) || (/(?:^|\/)(?:deno\.jsonc?|deno\.lock|package\.json)$/.test(path) && !FIXTURE.test(path));
}

/** Whether an edit to a Deno configuration file changed only its `version` (#615). */
export function denoConfigVersionOnly(path: string, before: string | undefined, after: string | undefined): boolean {
  if (!/(?:^|\/)deno\.jsonc?$/.test(path) || before === undefined || after === undefined) return false;
  const [old, current] = [parseJsonc(path, before), parseJsonc(path, after)];
  if (!old || !current || typeof old.version !== "string" || typeof current.version !== "string") return false;
  return JSON.stringify({ ...old, version: "" }) === JSON.stringify({ ...current, version: "" });
}

/**
 * What in the repository makes a package's `version` matter to its tests, or undefined when nothing does (#615).
 *
 * Deno resolves `jsr:@scope/name@1` to the local package only while its version satisfies the range, wherever
 * the import is written (libs/resolver/workspace.rs, read 2027-01-01), so a bump can swap local code for the
 * published package. A bare `@scope/name` is not tied to a range. The lockfile lists what remote packages
 * import, so it is read like an import map. In a script only strings and type directives count: a package's
 * documentation comments usually show how to import it. A program that runs `deno publish` reads the version too.
 */
export function denoVersionUse(
  project: DenoProjectProfile, config: string, files: readonly string[], read: (path: string) => string | undefined,
): string | undefined {
  const text = read(config);
  const json = text === undefined ? undefined : parseJsonc(config, text);
  if (!json) return `${config} could not be read`;
  const name = typeof json.name === "string" ? json.name : undefined;
  // `jsr:` at the end of a string is a specifier put together at run time.
  const names = (value: string): boolean => /\bjsr:\/?$/.test(value) || (name !== undefined && new RegExp(`\\bjsr:/?${escape(name)}(?![\\w-])`).test(value));
  for (const path of files) {
    const script = SCRIPT_FILE.test(path);
    if (!script && !isDenoGlobalFile(project, path)) continue;
    const content = read(path);
    if (content === undefined) return `${path} could not be read`;
    const publishes = script && RUNS_PROGRAM.test(content) && /\bpublish\b/.test(content);
    if (!content.includes("jsr:") && !publishes) continue;
    if (!script) {
      if (names(content)) return `${path} imports ${name} through jsr:`;
      continue;
    }
    let found = denoReferencedSpecifiers(content).some(({ specifier }) => names(specifier));
    let runsPublish = false;
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
        found ||= names(node.text);
        runsPublish ||= publishes && /\bpublish\b/.test(node.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(path, content, ts.ScriptTarget.Latest));
    if (found) return `${path} imports ${name ?? "a package"} through jsr:`;
    if (runsPublish) return `${path} may run deno publish`;
  }
  return undefined;
}

/** Modules a file names outside import statements: type directives and `import.meta.resolve("x")`. */
export function denoReferencedSpecifiers(text: string): { specifier: string; types: boolean }[] {
  const found: { specifier: string; types: boolean }[] = [];
  for (const match of text.matchAll(/@(?:deno|ts-self)-types\s*=\s*["']([^"'\n]+)["']|<reference\s+(?:types|path)\s*=\s*["']([^"'\n]+)["']|@jsxImportSource\s+([^\s*]+)/g)) {
    found.push({ specifier: match[1] ?? match[2] ?? `${match[3]}/jsx-runtime`, types: true });
  }
  for (const match of text.matchAll(/\bimport\.meta\.resolve\(\s*["'`]([^"'`\n$]+)["'`]\s*,?\s*\)/g)) found.push({ specifier: match[1]!, types: false });
  return found;
}

const RUNS_PROGRAM = /\bDeno\.(?:Command|run|spawn\w*|execPath)\b|\$\w*`[^`]*\bdeno\b/;
const CODE_PATH = /[\w@./-]*[\w-]\.(?:[cm]?[jt]s|[jt]sx)\b/g;

/**
 * Entry points a file runs in a child Deno process (`new Deno.Command(Deno.execPath(), { args: ["run", "-A",
 * "main.ts"] })`). No import says so, so a test of a command-line program would never be selected for a change
 * to it. Every string in such a file that names a code file counts. `unresolved` lists the calls that start Deno
 * without naming one, which the graph records as computed loads: the tests that reach them always run.
 */
export function denoSpawnedEntries(text: string, filePath: string): { paths: string[]; unresolved: string[] } {
  if (!RUNS_PROGRAM.test(text)) return { paths: [], unresolved: [] };
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const paths = new Set<string>();
  const unresolved: string[] = [];
  const codePaths = (node: ts.Node): string[] => {
    const found: string[] = [];
    const visit = (child: ts.Node): void => {
      if (ts.isImportDeclaration(child) || ts.isExportDeclaration(child)) return;
      if (ts.isStringLiteralLike(child) || ts.isTemplateHead(child) || ts.isTemplateMiddleOrTemplateTail(child)) found.push(...(child.text.match(CODE_PATH) ?? []));
      ts.forEachChild(child, visit);
    };
    visit(node);
    return found;
  };
  for (const path of codePaths(source)) paths.add(path);
  const visit = (node: ts.Node): void => {
    const call = (ts.isNewExpression(node) || ts.isCallExpression(node)) && /^Deno\.(?:Command|run|spawn\w*)$/.test(node.expression.getText(source)) ? node
      : ts.isTaggedTemplateExpression(node) && /^\$/.test(node.tag.getText(source)) && /\bdeno\b/.test(node.template.getText(source)) ? node : undefined;
    if (call) {
      const body = call.getText(source).replace(/\s+/g, " ");
      const program = ts.isTaggedTemplateExpression(call) ? undefined : call.arguments?.[0];
      // A literal program other than Deno or a shell (git, curl) runs no module of this repository.
      const other = program && ts.isStringLiteralLike(program) && !/(?:^|\/)(?:deno|sh|bash|zsh|cmd|pwsh|powershell)(?:\.exe)?$/.test(program.text);
      // Only as Deno's own subcommand: in `args: ["run", entry, "fmt"]` the word belongs to the program.
      const harmless = /(?:\bargs: ?\[ ?["'`]|`[^`]*\bdeno )(?:fmt|lint|--version|-V|--help|upgrade|types)\b/.test(body);
      if (!other && !harmless && !codePaths(call).length) unresolved.push(body.slice(0, 120));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { paths: [...paths], unresolved };
}
