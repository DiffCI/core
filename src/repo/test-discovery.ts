/**
 * Test discovery from test-runner configuration (2026-08-23, deepseek-harness benchmark Phase 2).
 *
 * Before this module DiffCI recognised a test file purely by the `.test.` / `.spec.` filename
 * convention, hardcoded in three places (analyzer discovery, graph node flag, impact classification).
 * On deepseek-harness that silently left 22 `*.snapshot.ts` and 136 `*.e2e.ts` suites - each run by
 * its own `vitest run --config vitest.<family>.config.ts` CI job - outside the modelled test universe.
 *
 * This module reads the repository's OWN declaration of what a test is: the `include` globs of
 * Vitest/Jest configuration files at the repository root. It is deliberately STATIC - config files
 * are never imported or executed (they are repo code); string literals are lifted out of
 * `include: [ ... ]` arrays (and `testMatch` for Jest) by a tolerant scanner. Anything it cannot read
 * is simply not added, so the worst case is the pre-existing `.test.`/`.spec.` behaviour.
 *
 * Families are derived from the filename token between the last two dots (`foo.e2e.ts` -> e2e) -
 * a convention, not a deepseek-specific rule - and the config file name (`vitest.e2e.config.ts`).
 * Families matter downstream: a snapshot or e2e file is a real test that can be SELECTED, but it is
 * executed by a different command (and may need credentials/browsers), so execution validation must
 * treat families separately. Nothing here changes selection policy; it only widens what counts as a
 * test. Repositories with no such config, or whose configs only restate `.test.`/`.spec.`, are
 * unaffected.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { scriptConfigs } from "./script-configs.js";
import { declaredWorkspaceRoots } from "./workspaces.js";
import { expandVitestConfig, exportsNoConfig } from "./vitest-config-source.js";
import { jestTestRegexGlobs } from "./jest-test-regex.js";
import { compileIgnoreRegexes, extractTestPatterns, isIgnoredPath, isUnderRoots, type ExtractedTestPatterns } from "./runner-universe.js";
import { join, posix, resolve } from "node:path";
import ts from "typescript";

export type TestFamily = "unit" | "snapshot" | "e2e" | "integration" | "benchmark";

export interface TestRunnerConfig {
  /** A known unsupported declaration that makes even a nonempty test universe incomplete. */
  discoveryError?: string;
  /** Includes a discovery error can plausibly govern. Undefined means it must block the profile. */
  discoveryErrorIncludes?: string[];
  /** Jest ignore patterns that may or may not apply: with these, only tests one of them matches are in doubt. */
  discoveryErrorIgnores?: string[];
  /** Jest `projects`: a file belongs to this config when one suite includes it and that suite does not ignore it. */
  suites?: { includes: string[]; ignoreRegexSources: string[] }[];
  /** An unreadable Vitest project only blocks changes that can reach its declared directory. */
  projectDiscoveryErrors?: { directory: string; message: string }[];
  /** Inline Vitest projects; undefined means no projects, null means ambiguous. `excludes` holds the
   * root `test.exclude` and the project's own, which `extends: true` concatenates. */
  projects?: { name: string; includes: string[]; excludes?: string[]; runtimeSelectionSafe: boolean }[] | null;
  runtimeSelectionUnsafe?: boolean;
  /** Its setup loads every source file of the package, imported by a test or not, so a change that reaches
   * the package can fail any of this config's tests (`@workflow/vitest`, #610). */
  loadsWholePackage?: boolean;
  /** Repo-relative config file, e.g. "vitest.e2e.config.ts". */
  file: string;
  runner: "vitest" | "jest";
  /** String-literal include globs lifted from the config (no evaluation). */
  includes: string[];
  /** package.json script names that invoke this config (`--config <file>`), or the bare runner
   * for the default config. Execution validation uses these to find the real CI command. */
  scripts: string[];
  /** Family implied by the config's name token ("vitest.e2e.config.ts" -> e2e); undefined for the
   * default config, whose files are classified individually by filename token. */
  family?: TestFamily;
  /** Vitest `exclude` globs declared by this config. */
  excludeGlobs: string[];
  /** Jest `testPathIgnorePatterns` - regex sources, not globs. */
  ignoreRegexSources: string[];
  /** Jest `roots`, repo-relative; empty means no restriction. */
  roots: string[];
  /** This config declared its own test globs at all. If false it relies on its runner defaults. */
  declaresTests: boolean;
  /** The runner DEFAULT config (`jest.config.ts`), not a named variant (`vitest.e2e.config.ts`). */
  isDefault: boolean;
  /**
   * Other repo-relative files this declaration was read from: the config files a Jest `projects` array
   * names (#480). Each decides part of the test universe and its own setup files, yet none matches a
   * runner-config filename, so a change to one is a discovery change that requires full validation.
   */
  inputs?: string[];
  /**
   * The declaration was COMPLETELY understood, so it may replace DiffCI conventional defaults.
   *
   * See the safety note in `runner-universe.ts`: narrowing on a half-read config could hide a test
   * the runner really executes, and a test DiffCI cannot see is a test it cannot select.
   */
  authoritative: boolean;
}

const PATH_MODULES = new Set(["path", "node:path", "path/posix", "node:path/posix"]);
const URL_MODULES = new Set(["url", "node:url"]);

/** Steps up and "here" only: `..`, `../../`, `.`. */
const PARENT_STEPS = /^\.{1,2}(?:\/\.{1,2})*\/?$/;

/** Resolves expressions built from the config file's own location to a directory, as a path relative to the one
 * holding the config ("." is that directory, "../.." two above it): `__dirname`, `import.meta.dirname`,
 * `dirname(fileURLToPath(import.meta.url))`, `fileURLToPath(new URL("../", import.meta.url))` and
 * `resolve(<one of these>, "..")`, possibly through a top-level `const`. `dirname`, `resolve` and
 * `fileURLToPath` count only when imported from node:path / node:url (named, default or namespace), so a
 * local function of the same name stays unsupported. Paperclip's packages/tailscale-https-broker sets
 * `root` this way (2026-11-11), and every change in the repository planned FULL.
 * A literal "." is the directory the runner starts in; `literals` says that is the config's own. */
function configDirectoryResolver(ast: ts.SourceFile, literals: boolean): (node: ts.Expression) => string | undefined {
  const named = new Map<string, string>();   // local name -> "dirname" | "resolve" | "fileURLToPath"
  const namespaces = new Map<string, "path" | "url">();
  const constants = new Map<string, ts.Expression>();
  const shadowed = new Set<string>();
  for (const statement of ast.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause && !statement.importClause.isTypeOnly) {
      const module = statement.moduleSpecifier.text;
      const kind = PATH_MODULES.has(module) ? "path" : URL_MODULES.has(module) ? "url" : undefined;
      if (!kind) continue;
      const clause = statement.importClause;
      if (clause.name) namespaces.set(clause.name.text, kind);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, kind);
      if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (kind === "path" && (imported === "dirname" || imported === "resolve") || kind === "url" && imported === "fileURLToPath") named.set(element.name.text, imported);
      }
    }
    if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) constants.set(declaration.name.text, declaration.initializer);
      }
    }
    if (ts.isFunctionDeclaration(statement) && statement.name) shadowed.add(statement.name.text);
  }
  // A name declared more than once (an inner variable, parameter or function shadowing the top-level
  // binding or import) could mean something else where it is used, so it is not trusted.
  const declarations = new Map<string, number>();
  const count = (name: ts.Node) => { if (ts.isIdentifier(name)) declarations.set(name.text, (declarations.get(name.text) ?? 0) + 1); };
  const collect = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
      || ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isBindingElement(node)) && node.name) count(node.name);
    if (ts.isImportClause(node) && node.name) count(node.name);
    ts.forEachChild(node, collect);
  };
  collect(ast);
  for (const [name, total] of declarations) if (total > 1) shadowed.add(name);
  for (const name of shadowed) { named.delete(name); namespaces.delete(name); constants.delete(name); }
  const unwrap = (node: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
    return node;
  };
  const importMeta = (node: ts.Expression, property: string) => ts.isPropertyAccessExpression(node) && node.name.text === property
    && ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword && node.expression.name.text === "meta";
  const callee = (node: ts.Expression): string | undefined => {
    node = unwrap(node);
    if (ts.isIdentifier(node)) return named.get(node.text);
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      const kind = namespaces.get(node.expression.text);
      const name = node.name.text;
      if (kind === "path" && (name === "dirname" || name === "resolve") || kind === "url" && name === "fileURLToPath") return name;
    }
    return undefined;
  };
  const isFile = (node: ts.Expression, depth = 0): boolean => {
    node = unwrap(node);
    if (depth > 4) return false;
    if (ts.isIdentifier(node)) {
      if (node.text === "__filename" && !declarations.has("__filename")) return true;
      const value = constants.get(node.text);
      return value !== undefined && isFile(value, depth + 1);
    }
    if (importMeta(node, "filename")) return true;
    return ts.isCallExpression(node) && callee(node.expression) === "fileURLToPath" && node.arguments.length === 1 && importMeta(unwrap(node.arguments[0]!), "url");
  };
  const steps = (node: ts.Expression): string | undefined => {
    node = unwrap(node);
    return (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && PARENT_STEPS.test(node.text) ? node.text : undefined;
  };
  const directoryOf = (node: ts.Expression, depth = 0): string | undefined => {
    node = unwrap(node);
    if (depth > 4) return undefined;
    if (literals && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && [".", "./", "./."].includes(node.text)) return ".";
    if (ts.isIdentifier(node)) {
      if (node.text === "__dirname" && !declarations.has("__dirname")) return ".";
      const value = constants.get(node.text);
      return value === undefined ? undefined : directoryOf(value, depth + 1);
    }
    if (importMeta(node, "dirname")) return ".";
    if (!ts.isCallExpression(node)) return undefined;
    const name = callee(node.expression);
    const args = node.arguments;
    if (name === "dirname") return args.length === 1 && isFile(args[0]!) ? "." : undefined;
    if (name === "resolve" && args.length >= 1) {
      const from = directoryOf(args[0]!, depth + 1);
      const rest = args.slice(1).map(steps);
      return from === undefined || rest.includes(undefined) ? undefined : posix.join(from, ...rest as string[]);
    }
    if (name === "fileURLToPath" && args.length === 1) {
      const url = unwrap(args[0]!);
      return ts.isNewExpression(url) && ts.isIdentifier(url.expression) && url.expression.text === "URL" && url.arguments?.length === 2
        && importMeta(unwrap(url.arguments[1]!), "url") ? steps(url.arguments[0]!) : undefined;
    }
    return undefined;
  };
  return (node) => {
    const directory = directoryOf(node);
    return directory === undefined ? undefined : posix.join(directory, ".").replace(/\/$/, "");
  };
}

/** Whether an expression names the directory holding the config file, which discovery already treats as the root. */
function configDirectoryMatcher(ast: ts.SourceFile): (node: ts.Expression) => boolean {
  const directoryOf = configDirectoryResolver(ast, true);
  return (node) => directoryOf(node) === ".";
}

/** Root-relative patterns cannot be interpreted as repository-relative patterns. Keep
 * default roots supported, but require full validation for roots we do not resolve. */
function unsupportedRoot(source: string, runner: "vitest" | "jest", projectRange?: readonly [number, number], nestedIn?: string): string | undefined {
  const key = runner === "jest" ? "rootDir" : "root";
  const ast = ts.createSourceFile("config.ts", source, ts.ScriptTarget.Latest, true);
  // Vite resolves `root` against the directory it is run in, so in a config kept in another folder a literal "."
  // is the package itself and `__dirname` is that folder. LobeHub's scripts/stylexMigration/verification config
  // climbs back to the package with `new URL("../../../", import.meta.url)` (2027-01-01: 40 of 40 commits FULL).
  const directoryOf = configDirectoryResolver(ast, false);
  const isConfigDirectory = nestedIn === undefined ? configDirectoryMatcher(ast) : (value: ts.Expression) => {
    const text = staticLiteralString(value, new Map());
    if (text !== undefined) return text === "." || text === "./";
    const directory = directoryOf(value);
    return directory !== undefined && posix.join(nestedIn, directory).replace(/\/$/, "") === ".";
  };
  let unsupported = false;
  const visit = (node: ts.Node): void => {
    // `root` inside a Vitest project governs that project only. The helper-project reader below
    // either models it or emits a blocker scoped to that project's literal `test.dir`.
    if (projectRange && node.getStart(ast) >= projectRange[0] && node.end <= projectRange[1]) return;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      && (ts.isPropertyAccessExpression(node.left) && node.left.name.text === key
        || ts.isElementAccessExpression(node.left) && ts.isStringLiteral(node.left.argumentExpression) && node.left.argumentExpression.text === key)) unsupported = true;
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
      && ((ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === key
        || ts.isComputedPropertyName(node.name) && ts.isStringLiteral(node.name.expression) && node.name.expression.text === key)) {
      // `{ root }` shorthand names a binding of the same name.
      const value = ts.isPropertyAssignment(node) ? node.initializer : node.name;
      if (!ts.isExpression(value) || !isConfigDirectory(value)) unsupported = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return unsupported ? `Unsupported ${runner} ${key}; root-relative test discovery requires full validation` : undefined;
}

/**
 * Why a Jest config's `testMatch` could not be read, or undefined when it was read or is absent.
 *
 * The conventional defaults stand in for globs DiffCI cannot read, but they only cover `.test.` and
 * `.spec.` names. A suite named by the unread glob (Expensify's `tests/unit/**\/*.${extension}`, about
 * 2,850 of 3,300 files) would then be neither selected nor missed: a silent false green.
 */
function unreadJestTestMatch(source: string, includesComplete: boolean): string | undefined {
  const ast = ts.createSourceFile("jest.config.ts", source, ts.ScriptTarget.Latest, true);
  let mentioned = false;
  let unread = false;
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === "testMatch") {
      mentioned = true;
      // `extractTestPatterns` reads exactly `testMatch: [...]` and `testMatch: NAME`. Any other place the
      // key appears (quoted or shorthand key, assignment, a call on the array) is not read there.
      const property = node.parent;
      if (!ts.isPropertyAssignment(property) || property.name !== node || !ts.isIdentifier(node)
        || !(ts.isArrayLiteralExpression(property.initializer) || ts.isIdentifier(property.initializer))) unread = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return mentioned && (unread || !includesComplete)
    ? "Jest testMatch is not a list of literal globs; full validation required" : undefined;
}

/**
 * The globs of a Jest config's `testRegex`, "unread" when any could not be read, undefined when it has none.
 * Left unread, the suite would be assumed to be the conventional `.test.`/`.spec.` one, as for `testMatch`.
 */
function jestRegexIncludes(repoPath: string, source: string): string[] | "unread" | undefined {
  const ast = ts.createSourceFile("jest.config.ts", source, ts.ScriptTarget.Latest, true);
  const constants = uniqueTopLevelConstants(ast);
  const directory = checkoutPath(repoPath);
  const globs: string[] = [];
  let unread = false;
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === "testRegex"
      // `const testRegex = ...` and the value in `testRegex: testRegex` only name a constant.
      && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)
      && !(ts.isIdentifier(node) && ts.isPropertyAssignment(node.parent) && node.parent.initializer === node)) {
      const property = node.parent;
      const value = ts.isPropertyAssignment(property) && property.name === node ? property.initializer
        : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
      const regexes = value && (jestStringList(value, constants, true) ?? staticGlobArray(value, constants, new Set(), false));
      if (!regexes) unread = true;
      for (const regex of regexes ?? []) {
        // Jest ignores an empty testRegex.
        if (!regex) continue;
        const found = regex.includes(ROOT_DIR_TOKEN) ? undefined : jestTestRegexGlobs(regex, directory);
        if (found) globs.push(...found);
        else unread = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return unread ? "unread" : globs.length ? [...new Set(globs)] : undefined;
}

/** `/<checkout folder>/<path inside it>/`: the end of `repoPath`, which may be a workspace package. */
function checkoutPath(repoPath: string): string {
  const directory = resolve(repoPath).replaceAll("\\", "/").replace(/\/+$/, "");
  let root = directory;
  while (!existsSync(join(root, ".git"))) {
    const parent = posix.dirname(root);
    if (parent === root || !parent.includes("/")) { root = directory; break; }
    root = parent;
  }
  return `${directory.slice(root.lastIndexOf("/"))}/`;
}

/** Whether `value` sets `testMatch` or `testRegex` anywhere, inline `projects` included. */
function namesJestTests(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => !Array.isArray(value) && (key === "testMatch" || key === "testRegex") || namesJestTests(item));
}

/**
 * The Jest settings of a JSON config, or of package.json's `jest` key, as the source of an equivalent config
 * file, when they say which files are tests. Without that they add nothing to the conventional suite, so
 * they are left out.
 */
function jsonJestSource(repoPath: string, file: string, always = false): string | undefined {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(join(repoPath, file), "utf8").replace(/^\uFEFF/, ""));
    if (posix.basename(file) === "package.json") settings = (settings as { jest?: unknown } | null)?.jest;
  } catch { return; }
  if (always) {
    if (settings === undefined) return "module.exports = {};\n";
    // package.json's `jest` may also be the path of a config file.
    if (settings === null || typeof settings !== "object") return;
  } else if (!namesJestTests(settings)) return;
  const write = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(write).join(", ")}]`;
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    return `{ ${Object.entries(value).map(([key, item]) => `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: ${write(item)}`).join(", ")} }`;
  };
  return `module.exports = ${write(settings)};\n`;
}

/**
 * Jest `rootDir` given as a literal path, and Jest `projects` that name sibling config files (#480).
 *
 * gaia-x gx-compliance (GitLab, observe trial 2026-12-15) keeps its suites in two configs at the
 * repository root and points at them from `jest.config.js` through `rootDir`:
 *
 *   module.exports = { projects: ['<rootDir>/../jest-unit.config.js', '<rootDir>/../jest-integration.config.js'], rootDir: 'src', ... }
 *
 * `unsupportedRoot` refuses any `rootDir` that is not the config's own directory, so every commit planned
 * FULL. Here a literal `rootDir` is resolved against the config's directory, as Jest does, and every
 * pattern that depends on it is rebased to a repo-relative glob:
 *
 *   - `<rootDir>/...` in `testMatch`, `roots` and `projects` becomes `<resolved rootDir>/...`;
 *   - a `**\/...` `testMatch` glob (Jest matches it against the absolute path, but only for files under
 *     `roots`) becomes `<root>/**\/...` for each root, `roots` defaulting to `[rootDir]`;
 *   - a `testRegex` is modelled only in the one shape that is a filename suffix test:
 *     `[^][.*]<literal suffix without "/">$`, e.g. `.*\.spec\.ts$`, which is exactly `**\/*.spec.ts`;
 *   - neither key means Jest's documented default `testMatch`, rebased the same way.
 *
 * A `projects` entry must be a `<rootDir>/` path to a JS/TS config file inside the repository, read the
 * same way with its own `rootDir` (default: its own directory). The universe is the union of the
 * projects' globs. Their setup files are read by runner-setup-files.ts, and the project files themselves
 * are returned as `inputs`, so a change to one keeps the full run.
 *
 * Everything that narrows Jest's crawl further (`testPathIgnorePatterns`, `modulePathIgnorePatterns`,
 * `moduleFileExtensions`, a project's `roots` intersected with a `<rootDir>` glob) is left out: the
 * modelled universe can only be WIDER than what Jest runs. Anything not fully understood - a computed or
 * non-literal value, a spread, a write to the config object, a preset that could carry its own
 * `testMatch`/`roots`, nested or glob `projects`, any other `testRegex` - returns a precise blocker and
 * the full fallback stays. Wrong-wide costs compute; wrong-narrow is a false green.
 */
const JEST_DEFAULT_TEST_MATCH = ["**/__tests__/**/*.?([mc])[jt]s?(x)", "**/?(*.)+(spec|test).?([mc])[jt]s?(x)"];
/** Keys that decide where a Jest project looks for tests; only the root object may set them. */
const JEST_DISCOVERY_KEYS = new Set(["rootDir", "roots", "testMatch", "testRegex", "projects", "preset"]);
const JEST_PROJECT_FILE = /\.(?:ts|mts|cts|js|mjs|cjs)$/;
/** ts-jest presets set a transform only, never `testMatch`, `testRegex` or `roots`. */
const SAFE_JEST_PRESET = /^ts-jest(?:\/[\w/-]+)?$/;
/** `.*\.spec\.ts$`, `^.*\.spec-integration\.ts$`, `\.test\.js$`: "the path ends with this literal". */
const SUFFIX_TEST_REGEX = /^(?:\^?\.\*)?((?:\\\.|[A-Za-z0-9_-])+)\$$/;
const ROOT_DIR_TOKEN = "<rootDir>";

/** `path` under `base`, normalized and repo-relative ("" is the root), or undefined if it leaves the repo. */
function jestRepoRelative(base: string, path: string): string | undefined {
  if (path.startsWith("/") || path.includes("\\") || /^[A-Za-z]:/.test(path) || path.includes(ROOT_DIR_TOKEN)) return;
  const joined = posix.normalize(posix.join(base || ".", path)).replace(/\/+$/, "");
  if (joined === ".." || joined.startsWith("../")) return;
  return joined === "." ? "" : joined;
}

/** `<rootDir>/x` (or a relative `x`, which Jest resolves against rootDir too) for `roots` and setup paths. */
function jestRootDirPath(rootDir: string, value: string): string | undefined {
  if (value === ROOT_DIR_TOKEN) return rootDir;
  if (value.startsWith(`${ROOT_DIR_TOKEN}/`)) return jestRepoRelative(rootDir, value.slice(ROOT_DIR_TOKEN.length + 1));
  return jestRepoRelative(rootDir, value);
}

interface JestConfigRead {
  rootDir: string;
  properties: Map<string, ts.Expression>;
  constants: Map<string, ts.Expression>;
}

/** The root object of a Jest config and its resolved `rootDir`, or the reason it cannot be read. */
function readJestConfig(source: string, directory: string, label: string): JestConfigRead | { error: string } {
  const ast = ts.createSourceFile("jest.config.ts", source, ts.ScriptTarget.Latest, true);
  const object = staticVitestRootObject(ast);
  const properties = objectProperties(object);
  if (!object || !properties) return { error: `${label} does not export one static configuration object` };
  // A discovery key outside the root object (`config.rootDir = ...`, `module.exports.roots = ...`, a
  // nested object), or `module.exports` touched again (`Object.assign(module.exports, ...)`), may change
  // what was read here.
  const keyName = (node: ts.Node): string | undefined =>
    ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined;
  let moduleExports = 0;
  let stray: string | undefined;
  const visit = (node: ts.Node): void => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && node.parent !== object) {
      const name = keyName(node.name);
      if (name && JEST_DISCOVERY_KEYS.has(name)) stray ??= name;
    }
    if (ts.isComputedPropertyName(node)) {
      const name = keyName(node.expression);
      if (name && JEST_DISCOVERY_KEYS.has(name)) stray ??= name;
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text !== "exports" && JEST_DISCOVERY_KEYS.has(node.name.text)) stray ??= node.name.text;
    if (ts.isElementAccessExpression(node)) {
      const name = keyName(node.argumentExpression);
      if (name && JEST_DISCOVERY_KEYS.has(name)) stray ??= name;
    }
    if ((ts.isPropertyAccessExpression(node) && node.name.text === "exports" || ts.isElementAccessExpression(node) && keyName(node.argumentExpression) === "exports")
      && ts.isIdentifier(node.expression) && node.expression.text === "module") moduleExports++;
    ts.forEachChild(node, visit);
  };
  visit(ast);
  if (stray) return { error: `${label} sets ${stray} outside its exported configuration object` };
  if (moduleExports > 1) return { error: `${label} assigns module.exports more than once` };
  const constants = uniqueTopLevelConstants(ast);
  const rootDirValue = properties.get("rootDir");
  let rootDir = directory;
  if (rootDirValue && !configDirectoryMatcher(ast)(rootDirValue)) {
    const literal = staticLiteralString(rootDirValue, constants);
    const resolved = literal === undefined ? undefined : jestRepoRelative(directory, literal);
    if (resolved === undefined) return { error: `${label} rootDir is not a literal path inside the repository` };
    rootDir = resolved;
  }
  const preset = properties.get("preset");
  if (preset) {
    const name = staticLiteralString(preset, constants);
    if (name === undefined || !SAFE_JEST_PRESET.test(name)) return { error: `${label} preset ${name ?? "(computed)"} may declare its own test locations` };
  }
  return { rootDir, properties, constants };
}

/** String literals of an array (or a lone string, which `testRegex` allows); undefined if any is not one. */
function jestStringList(value: ts.Expression, constants: ReadonlyMap<string, ts.Expression>, allowSingle: boolean): string[] | undefined {
  const expression = unwrapConfigExpression(value);
  if (allowSingle) {
    const single = staticLiteralString(expression, constants);
    if (single !== undefined) return [single];
  }
  if (!ts.isArrayLiteralExpression(expression)) return;
  const values: string[] = [];
  for (const element of expression.elements) {
    const literal = staticLiteralString(element, constants);
    if (literal === undefined) return;
    values.push(literal);
  }
  return values;
}

/** Repo-relative test globs of one Jest project (`checkout` as from `checkoutPath`), or the reason they cannot be modelled. */
function jestProjectGlobs(config: JestConfigRead, label: string, checkout: string): string[] | { error: string } {
  const { rootDir, properties, constants } = config;
  if (properties.has("projects")) return { error: `${label} nests projects` };
  if (properties.has("testMatch") && properties.has("testRegex")) return { error: `${label} sets both testMatch and testRegex` };
  let roots = [rootDir];
  const rootsValue = properties.get("roots");
  if (rootsValue) {
    const literals = jestStringList(rootsValue, constants, false);
    const resolved = literals?.map((root) => jestRootDirPath(rootDir, root));
    if (!resolved?.length || resolved.some((root) => root === undefined)) return { error: `${label} roots are not literal paths inside the repository` };
    roots = resolved as string[];
  }
  const underRoots = (glob: string): string[] => roots.map((root) => root ? `${root}/${glob}` : glob);
  const globs: string[] = [];
  const testMatch = properties.get("testMatch");
  const testRegex = properties.get("testRegex");
  if (testMatch) {
    const literals = jestStringList(testMatch, constants, false);
    if (!literals) return { error: `${label} testMatch is not a list of literal globs` };
    for (const glob of literals) {
      // A negation only removes files; leaving it out keeps the universe wider.
      if (glob.startsWith("!")) continue;
      if (glob.startsWith(`${ROOT_DIR_TOKEN}/`)) {
        const rebased = jestRepoRelative(rootDir, glob.slice(ROOT_DIR_TOKEN.length + 1));
        if (rebased === undefined || rebased === "") return { error: `${label} testMatch ${glob} leaves the repository` };
        globs.push(rebased);
      } else if (glob.startsWith("**/")) {
        globs.push(...underRoots(glob));
      } else {
        return { error: `${label} testMatch ${glob} is neither <rootDir>/ nor **/ relative` };
      }
    }
  } else if (testRegex) {
    const literals = jestStringList(testRegex, constants, true);
    if (!literals) return { error: `${label} testRegex is not a literal` };
    for (const regex of literals) {
      const suffix = SUFFIX_TEST_REGEX.exec(regex)?.[1];
      if (suffix === undefined) {
        for (const root of roots) {
          const found = regex.includes(ROOT_DIR_TOKEN) ? undefined : jestTestRegexGlobs(regex, root ? `${checkout}${root}/` : checkout);
          if (!found) return { error: `${label} testRegex ${regex} is not a pattern DiffCI can read` };
          globs.push(...found.map((glob) => root ? `${root}/${glob}` : glob));
        }
        continue;
      }
      globs.push(...underRoots(`**/*${suffix.replace(/\\\./g, ".")}`));
    }
  } else {
    globs.push(...JEST_DEFAULT_TEST_MATCH.flatMap(underRoots));
  }
  if (!globs.length) return { error: `${label} declares no positive test pattern` };
  return globs;
}

/**
 * The universe of a Jest config that is not in the directory its patterns are relative to: a root config whose
 * `rootDir` `unsupportedRoot` refused (see the note above), or one a script names in another folder.
 */
function jestRootDirModel(repoPath: string, file: string, source: string): { includes: string[]; inputs: string[] } | { error: string } {
  const blocker = (detail: string) => ({ error: `Unsupported jest rootDir; ${detail}; root-relative test discovery requires full validation` });
  const checkout = checkoutPath(repoPath);
  const root = readJestConfig(source, posix.dirname(file) === "." ? "" : posix.dirname(file), file);
  if ("error" in root) return blocker(root.error);
  const projects = root.properties.get("projects");
  if (!projects) {
    const globs = jestProjectGlobs(root, file, checkout);
    return Array.isArray(globs) ? { includes: [...new Set(globs)], inputs: [] } : blocker(globs.error);
  }
  // Path projects are standalone configs: Jest does not apply the root's testMatch or roots to them.
  // A root that sets them anyway is a shape DiffCI has not seen, so it is not guessed at.
  for (const key of ["roots", "testMatch", "testRegex"]) if (root.properties.has(key)) return blocker(`${file} sets ${key} beside projects`);
  const entries = jestStringList(projects, root.constants, false);
  if (!entries?.length) return blocker(`${file} projects is not a list of literal paths`);
  const includes: string[] = [];
  const inputs: string[] = [];
  for (const entry of entries) {
    // Jest resolves a project path without <rootDir> against the working directory, and expands globs and
    // directories itself; only an explicit <rootDir>/ file path is resolved here.
    const target = entry.startsWith(`${ROOT_DIR_TOKEN}/`) && !/[*?[\]{}!]/.test(entry)
      ? jestRepoRelative(root.rootDir, entry.slice(ROOT_DIR_TOKEN.length + 1)) : undefined;
    if (!target || !JEST_PROJECT_FILE.test(target) || target === file) return blocker(`${file} project ${entry} is not a <rootDir>/ path to a config file`);
    let projectSource: string;
    try {
      const full = join(repoPath, target);
      if (!statSync(full).isFile()) return blocker(`${file} project ${entry} is not a file`);
      projectSource = readFileSync(full, "utf8");
    } catch {
      return blocker(`${file} project ${entry} could not be read`);
    }
    const directory = posix.dirname(target) === "." ? "" : posix.dirname(target);
    const project = readJestConfig(projectSource, directory, target);
    if ("error" in project) return blocker(project.error);
    const globs = jestProjectGlobs(project, target, checkout);
    if (!Array.isArray(globs)) return blocker(globs.error);
    includes.push(...globs);
    inputs.push(target);
  }
  return { includes: [...new Set(includes)], inputs: [...new Set(inputs)] };
}

interface JestDefaultSuite {
  includes: string[];
  suites?: NonNullable<TestRunnerConfig["suites"]>;
  errors: { directory: string; message: string }[];
  files: string[];
  /** Globs of the part that runs under this config's own ignore patterns. */
  own: string[];
}

const JEST_DIRECTORY_CONFIG = /^jest\.config\.(?:[cm]?[jt]s|json)$/;

/**
 * What a root Jest config that names no tests itself runs (#610): Jest's documented default patterns, and the
 * same for each directory or config file its `projects` names. Every project is a configuration of its own,
 * so the root's ignore patterns only bind `<rootDir>` itself. A project that cannot be read governs its
 * directory. Undefined when the list, or where a project looks for tests, cannot be told.
 */
function jestDefaultSuite(repoPath: string, file: string, source: string, ignoreRegexSources: string[]): JestDefaultSuite | undefined {
  const checkout = checkoutPath(repoPath);
  const read = readJestConfig(source, "", file);
  if ("error" in read) return;
  const list = read.properties.get("projects");
  if (!list) {
    const globs = jestProjectGlobs(read, file, checkout);
    return Array.isArray(globs) ? { includes: globs, errors: [], files: [], own: globs } : undefined;
  }
  const entries = jestStringList(list, read.constants, false);
  // Jest resolves an entry without <rootDir> against the working directory, and has no negated entries.
  if (read.rootDir || !entries?.length || entries.some((entry) => entry !== ROOT_DIR_TOKEN && !entry.startsWith(`${ROOT_DIR_TOKEN}/`))) return;
  const targets = projectTargets(repoPath, entries);
  if (!targets?.length) return;

  const suites: NonNullable<TestRunnerConfig["suites"]> = [];
  const errors: JestDefaultSuite["errors"] = [];
  const files: string[] = [];
  const own: string[] = [];
  for (const target of targets) {
    let directory = target.path;
    let config = target.path;
    if (target.file) {
      // A glob's other matches (a README) are not projects.
      if (!JEST_PROJECT_FILE.test(config) && !config.endsWith(".json")) continue;
      directory = posix.dirname(config) === "." ? "" : posix.dirname(config);
    } else {
      const names = readdirSync(join(repoPath, directory));
      const found = names.filter((name) => JEST_DIRECTORY_CONFIG.test(name));
      if (names.includes("package.json") && (!found.length || jsonJestSource(repoPath, posix.join(directory, "package.json"), true) !== "module.exports = {};\n")) found.push("package.json");
      // Jest refuses several configs, and climbs to the parent's when there is none.
      if (found.length !== 1) return;
      config = posix.join(directory, found[0]!);
    }
    const itself = config === file;
    let text: string | undefined;
    try { text = itself ? source : config.endsWith(".json") ? jsonJestSource(repoPath, config, true) : readFileSync(join(repoPath, config), "utf8"); } catch { return; }
    if (text === undefined) return;
    if (!itself && !config.endsWith("package.json")) files.push(config);
    const project = readJestConfig(text, directory, config);
    // Projects are only read from the root config.
    if (!("error" in project)) project.properties.delete("projects");
    const globs = "error" in project ? project : jestProjectGlobs(project, config, checkout);
    if (Array.isArray(globs)) {
      suites.push({ includes: globs, ignoreRegexSources: itself ? ignoreRegexSources : [] });
      if (itself) own.push(...globs);
      continue;
    }
    // An unread rootDir or roots could send it anywhere.
    if (!directory || /\b(?:rootDir|roots)["']?\s*[:,}]/.test(stripComments(text))) return;
    errors.push({ directory, message: `Jest project could not be statically read; full validation required (${config})` });
  }
  return { includes: [...new Set(suites.flatMap(({ includes }) => includes))], suites, errors, files, own };
}

/**
 * The `testPathIgnorePatterns` of a Jest config that only apply on one side of a condition, such as
 * `...(supportsRequireEsm ? [] : ['/packages/jest-environment-jsdom.*\/'])`; undefined when any part of the
 * list is something else. Every other entry is a literal, which `extractTestPatterns` reads.
 */
function conditionalJestIgnores(source: string, file: string): string[] | undefined {
  const config = readJestConfig(source, "", file);
  const value = "error" in config ? undefined : config.properties.get("testPathIgnorePatterns");
  const list = value && unwrapConfigExpression(value);
  if ("error" in config || !list || !ts.isArrayLiteralExpression(list)) return;
  const conditional: string[] = [];
  for (const element of list.elements) {
    if (ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element)) continue;
    const spread = ts.isSpreadElement(element) ? unwrapConfigExpression(element.expression) : undefined;
    if (!spread || !ts.isConditionalExpression(spread)) return;
    for (const branch of [spread.whenTrue, spread.whenFalse]) {
      const patterns = jestStringList(branch, config.constants, false);
      // A pattern that does not compile would be dropped, and with it the doubt.
      if (!patterns || patterns.some((pattern) => pattern.includes(ROOT_DIR_TOKEN)) || compileIgnoreRegexes(patterns).length !== patterns.length) return;
      conditional.push(...patterns);
    }
  }
  return conditional;
}

interface TestDiscoveryProfile {
  testRunnerConfigs?: TestRunnerConfig[];
  workspaceTestPackages?: { packageRoot: string; profile: TestDiscoveryProfile }[];
}

/**
 * Discovery blockers from the root suite always matter. A workspace package's config, however, only
 * governs that package's test command: an unsupported shared Vitest helper in one package must not
 * turn a change confined to a different package into a repository-wide FULL fallback (#376).
 *
 * `reachedPaths` is repo-relative at this level. Recursive calls strip the owning workspace prefix,
 * so nested workspaces are scoped the same way. Omit it only for diagnostics that intentionally list
 * every known blocker.
 *
 * `inputPaths` are the paths checked against each config's `inputs`; every reached path unless given.
 */
export function testDiscoveryErrors(profile: TestDiscoveryProfile, reachedPaths?: readonly string[], inputPaths = reachedPaths): string[] {
  // Planner recursion visits an otherwise-unselected package to retain e.g. a package-wide type phase.
  // With no runtime path for this profile, its runner config does not participate in this command.
  const own = reachedPaths === undefined || reachedPaths.length > 0
    ? (profile.testRunnerConfigs ?? []).flatMap(config => {
        const reachesConfigError = config.discoveryErrorIncludes === undefined || reachedPaths === undefined
          || reachedPaths.some(path => isUnderRoots(path, config.roots)
            && config.discoveryErrorIncludes!.some(glob => matchesGlob(path, glob))
            && (!config.discoveryErrorIgnores || isIgnoredPath(path, compileIgnoreRegexes(config.discoveryErrorIgnores))));
        const global = config.discoveryError && reachesConfigError ? [`${config.file}: ${config.discoveryError}`] : [];
        const scoped = (config.projectDiscoveryErrors ?? []).flatMap(error => {
          const reachesProject = reachedPaths === undefined || error.directory === ""
            || reachedPaths.some(path => path === error.directory || path.startsWith(`${error.directory}/`));
          return reachesProject ? [`${config.file}: ${error.message}`] : [];
        });
        // A Jest project config named by `projects` (#480) or a config only a script names is read here, not by the config-change rules.
        const inputs = inputPaths === undefined ? [] : (config.inputs ?? []).filter(input => inputPaths.includes(input))
          .map(input => `${config.file}: ${config.runner === "jest" ? "Jest project" : "Vitest"} configuration ${input} changed; full validation required`);
        return [...global, ...scoped, ...inputs];
      })
    : [];
  return [
    ...own,
    ...(profile.workspaceTestPackages ?? []).flatMap((suite) => {
      const prefix = `${suite.packageRoot}/`;
      const reached = reachedPaths?.filter(path => path.startsWith(prefix));
      if (reachedPaths !== undefined && !reached?.length) return [];
      return testDiscoveryErrors(suite.profile, reached?.map(path => path.slice(prefix.length)), inputPaths?.filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length)))
        .map(reason => `${suite.packageRoot}/${reason}`);
    }),
  ];
}

function runtimeIsolationUnsafe(source: string, projectRange?: readonly [number, number]): boolean {
  const ast = ts.createSourceFile("config.ts", source, ts.ScriptTarget.Latest, true);
  let unsafe = false;
  const visit = (node: ts.Node): void => {
    if (projectRange && node.getStart(ast) >= projectRange[0] && node.end <= projectRange[1]) return;
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === "isolate" && node.initializer.kind !== ts.SyntaxKind.TrueKeyword) unsafe = true;
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return unsafe;
}

function inlineProjects(source: string, readModule?: ConfigModuleReader): TestRunnerConfig["projects"] {
  const ast = ts.createSourceFile("config.ts", source, ts.ScriptTarget.Latest, true);
  let found: ts.Node[] = [];
  let sharedState = false;
  const visit = (node: ts.Node): void => {
    // Only `test.projects`: plugin options use the same name (LobeHub's `tsconfigPaths({ projects })`).
    if (ts.isPropertyAssignment(node) && node.name.getText(ast) === "projects" && ts.isObjectLiteralExpression(node.parent)
      && ts.isPropertyAssignment(node.parent.parent) && node.parent.parent.name.getText(ast) === "test") found.push(node.initializer);
    if (ts.isPropertyAssignment(node) && node.name.getText(ast) === "isolate" && node.initializer.kind !== ts.SyntaxKind.TrueKeyword) sharedState = true;
    ts.forEachChild(node, visit);
  };
  visit(ast);
  if (!found.length) return undefined;
  if (found.length !== 1 || !ts.isArrayLiteralExpression(found[0]!)) return null;
  const properties = (node: ts.Node): Map<string, ts.Expression> | undefined => {
    if (!ts.isObjectLiteralExpression(node)) return;
    const values = new Map<string, ts.Expression>();
    for (const property of node.properties) {
      // `{ alias, exclude }` shorthand names a binding of the same name.
      const value = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
      if (!value || !property.name || !ts.isIdentifier(property.name) || values.has(property.name.text)) return;
      values.set(property.name.text, value);
    }
    return values;
  };
  const constants = new Map([...importedStringConstants(ast, { readModule }), ...uniqueTopLevelConstants(ast)]);
  const defaults = vitestConfigDefaultNames(ast);
  const strings = (node: ts.Expression, allowVitestDefaultExclude = false): string[] | undefined =>
    staticGlobArray(node, constants, defaults, allowVitestDefaultExclude);
  const projects: NonNullable<TestRunnerConfig["projects"]> = [];
  const inherited = properties(found[0].parent.parent);
  // Root options that only shape how each file is loaded or reported. Running a subset of files under
  // them runs each file exactly as the full run would (2026-11-04: LobeHub's root sets alias, deps,
  // environment, exclude, globals and server.deps beside setupFiles and coverage).
  const inheritedSafe = inherited && [...inherited.keys()].every(key => ["projects", "coverage", "setupFiles", "globalSetup", "isolate", "alias", "deps", "environment", "exclude", "globals", "server"].includes(key));
  const inheritedExclude = inherited?.get("exclude");
  const rootExcludes = inheritedExclude ? strings(inheritedExclude, true) : [];
  if (!rootExcludes) return null;
  let paths = 0;
  for (const element of found[0].elements) {
    // Projects named by path are read by pathProjects().
    if (staticLiteralString(element, constants) !== undefined) { paths += 1; continue; }
    const project = properties(element);
    // Without `extends: true` a project takes nothing from the root, so its own options are all there is.
    const extending = project?.get("extends");
    const extendsRoot = extending?.kind === ts.SyntaxKind.TrueKeyword;
    const standalone = project !== undefined && (!extending || extending.kind === ts.SyntaxKind.FalseKeyword)
      && !project.has("root") && !(project.has("plugins") && pluginsMayConfigureTests(project.get("plugins")!, ast));
    const test = project?.get("test");
    const fields = test && properties(test);
    const name = fields?.get("name");
    const include = fields?.get("include");
    const exclude = fields?.get("exclude");
    // `extends: true` concatenates arrays, so a project without `include` takes the root's, and with no
    // root include Vitest's default. A root include is not modelled.
    const runtimeIncludes = include ? strings(include) : extendsRoot && inherited?.has("include") ? undefined : [VITEST_DEFAULT_INCLUDE];
    // A type-check project runs `typecheck.include` (Vitest's default when absent): with `only: true`
    // instead of its runtime tests, with `enabled: true` beside them (nuqs's `types` project, #417).
    const typecheck = fields?.get("typecheck");
    const typecheckFields = typecheck && properties(typecheck);
    const typecheckOnly = typecheckFields?.get("only")?.kind === ts.SyntaxKind.TrueKeyword;
    const typecheckEnabled = typecheckOnly || typecheckFields?.get("enabled")?.kind === ts.SyntaxKind.TrueKeyword;
    const typecheckInclude = typecheckFields?.get("include");
    const typecheckIncludes = !typecheckEnabled ? [] : typecheckInclude ? strings(typecheckInclude) : [VITEST_TYPECHECK_DEFAULT_INCLUDE];
    if (typecheck && (!typecheckFields || !typecheckIncludes)) return null;
    const includes = typecheckOnly ? typecheckIncludes : runtimeIncludes && [...runtimeIncludes, ...typecheckIncludes!];
    const excludes = exclude ? strings(exclude, true) : [];
    if (!project || !(extendsRoot ? project.size === 2 : standalone && fields && !fields.has("dir") && !fields.has("root") && !fields.has("projects")) || !fields || !name || !ts.isStringLiteral(name) || !/^[\w-]+$/.test(name.text) || !includes?.length || !excludes) return null;
    if (projects.some(value => value.name === name.text)) return null;
    const inheritedExcludes = extendsRoot ? rootExcludes : [];
    projects.push({
      name: name.text,
      includes,
      ...(inheritedExcludes.length || excludes.length ? { excludes: [...new Set([...inheritedExcludes, ...excludes])] } : {}),
      runtimeSelectionSafe: (!extendsRoot || Boolean(inheritedSafe)) && !sharedState && [...fields.keys()].every(key => ["name", "include", "exclude", "environment", "isolate"].includes(key)),
    });
  }
  return projects.length || paths ? projects : null;
}

interface PathProjectDiscovery {
  projects: NonNullable<TestRunnerConfig["projects"]>;
  errors: { directory: string; message: string }[];
  /** Repo-relative config files the projects were read from. */
  files: string[];
}

const VITEST_PROJECT_CONFIG = /^vite(?:st)?(?:\.[\w-]+)?\.config\.(?:[cm]?[jt]s)$/;
const GLOB_CHARACTERS = /[*?[\]{}]|[!+@]\(/;
/** Options that only shape how one file is loaded or reported, so a subset of files runs as the full run would. */
const PER_FILE_TEST_OPTIONS = new Set(["name", "root", "include", "exclude", "environment", "isolate", "setupFiles", "globalSetup", "alias", "deps", "globals", "server", "coverage", "testTimeout", "hookTimeout", "teardownTimeout", "watch"]);

/** Files and directories a Vitest `projects` list names, or undefined when one cannot be resolved here. */
function projectTargets(repoPath: string, entries: readonly string[]): { path: string; file: boolean }[] | undefined {
  const targets = new Map<string, boolean>();
  const negated: string[] = [];
  const globs: string[] = [];
  for (const entry of entries) {
    const path = entry.replace(/^(!?)<rootDir>\//, "$1").replace(/^(!?)(?:\.\/)+/, "$1").replace(/\/+$/, "");
    const bare = path.replace(/^!/, "");
    if (path.includes("\\") || bare.startsWith("/") || /^[A-Za-z]:/.test(bare) || bare.split("/").includes("..")) return;
    if (/^!(?!\()/.test(path)) { negated.push(bare); continue; }
    if (GLOB_CHARACTERS.test(path)) { globs.push(path); continue; }
    const directory = path === "." || path === "<rootDir>" ? "" : path;
    try { targets.set(directory, statSync(join(repoPath, directory)).isFile()); } catch { return; }
  }
  for (const glob of globs) {
    const segments = glob.split("/");
    const fixed = segments.findIndex((segment) => GLOB_CHARACTERS.test(segment));
    // A brace group may hold a slash, which makes the depth unknown.
    const deepest = segments.some((segment) => segment.includes("**")) || glob.includes("{") ? Infinity : segments.length;
    const walk = (directory: string, depth: number): void => {
      let entriesHere;
      try { entriesHere = readdirSync(join(repoPath, directory), { withFileTypes: true }); } catch { return; }
      for (const item of entriesHere) {
        if (item.name === "node_modules" || item.name === ".git") continue;
        const path = directory ? `${directory}/${item.name}` : item.name;
        if (item.isFile() ? !matchesGlob(path, glob) : !item.isDirectory()) continue;
        if (item.isFile() || matchesGlob(path, glob)) targets.set(path, item.isFile());
        if (item.isDirectory() && depth < deepest) walk(path, depth + 1);
      }
    };
    walk(segments.slice(0, fixed).join("/"), fixed + 1);
  }
  return [...targets].filter(([path]) => !negated.some((glob) => matchesGlob(path, glob)))
    .map(([path, file]) => ({ path, file })).sort((a, b) => a.path < b.path ? -1 : 1);
}

/**
 * Vitest `projects` entries that name a directory or a config file, by path or glob (#610, Strapi's
 * `['packages/**\/vitest*.config.*', ...]`). Each is a configuration of its own, rooted at its directory,
 * that inherits nothing from the root config. One that cannot be read governs only that directory, so it
 * blocks only changes that reach it. Returns undefined when no entry is a path, null when the list itself
 * cannot be resolved.
 */
function pathProjects(repoPath: string, source: string, moduleReader: (directory: string) => ConfigModuleReader): PathProjectDiscovery | null | undefined {
  const ast = ts.createSourceFile("config.ts", source, ts.ScriptTarget.Latest, true);
  const test = objectProperties(staticVitestRootObject(ast))?.get("test");
  const list = test && testOptionProperties(unwrapConfigExpression(test))?.get("projects");
  const array = list && unwrapConfigExpression(list);
  if (!array || !ts.isArrayLiteralExpression(array)) return undefined;
  const constants = uniqueTopLevelConstants(ast);
  const entries = array.elements.flatMap((element) => staticLiteralString(element, constants) ?? []);
  if (!entries.length) return undefined;
  const targets = projectTargets(repoPath, entries);
  if (!targets) return null;

  const result: PathProjectDiscovery = { projects: [], errors: [], files: [] };
  const seen = new Set<string>();
  for (const target of targets) {
    let directory = target.path;
    let file: string | undefined;
    if (target.file) {
      file = target.path;
      directory = posix.dirname(file) === "." ? "" : posix.dirname(file);
      // Vitest refuses to start on any other file name.
      if (!VITEST_PROJECT_CONFIG.test(posix.basename(file))) return null;
    } else {
      const names = readdirSync(join(repoPath, directory));
      const name = ["vitest", "vite"].flatMap((prefix) => ["ts", "mts", "cts", "js", "mjs", "cjs"].map((extension) => `${prefix}.config.${extension}`)).find((candidate) => names.includes(candidate));
      if (name) file = directory ? `${directory}/${name}` : name;
    }
    if (file ? seen.has(file) : seen.has(`${directory}/`)) continue;
    seen.add(file ?? `${directory}/`);
    if (file) result.files.push(file);
    const project = readPathProject(repoPath, directory, file, moduleReader, result.files);
    if (!project) result.errors.push({ directory, message: `Vitest project could not be statically read; full validation required (${file ?? directory})` });
    else if (project === "outside") return null;
    else result.projects.push(project);
  }
  result.files = [...new Set(result.files)];
  return result;
}

/** Whether `directory` is a declared workspace package whose own `test` script runs its tests. */
function ownsTestScript(repoPath: string, directory: string): boolean {
  if (!directory || !declaredWorkspaceRoots(repoPath).includes(directory)) return false;
  try {
    const manifest = JSON.parse(readFileSync(join(repoPath, directory, "package.json"), "utf8")) as { scripts?: { test?: string } };
    return Boolean(manifest.scripts?.test?.trim());
  } catch { return false; }
}

/** One path project with repo-relative globs; undefined when unreadable, "outside" when its tests leave its directory. */
function readPathProject(
  repoPath: string,
  directory: string,
  file: string | undefined,
  moduleReader: (directory: string) => ConfigModuleReader,
  /** Receives the other files the config was read from. */
  files: string[],
): NonNullable<TestRunnerConfig["projects"]>[number] | "outside" | undefined {
  const full = join(repoPath, directory);
  let name: string | undefined;
  let includes = [VITEST_DEFAULT_INCLUDE];
  let excludes: string[] = [];
  let runtimeSelectionSafe = true;
  if (file) {
    let source: string;
    try { source = readFileSync(join(repoPath, file), "utf8"); } catch { return; }
    // Vitest resolves a project's `test.dir` against the directory it runs in, not the project's own (checked
    // with 5.1.2), so its tests are elsewhere.
    if (/\bdir["']?\s*[:,}]/.test(stripComments(source))) return "outside";
    // A vite.config's plugins are not trusted to leave the tests alone, as for a root config.
    const allowPlugins = posix.basename(file).startsWith("vitest");
    const readModule = moduleReader(full);
    let config = staticVitestConfig(source, { allowPlugins, readModule });
    if (!config) {
      const expanded = expandVitestConfig(source, readModule);
      config = expanded && staticVitestConfig(expanded.source, { allowPlugins, readModule });
      if (expanded && config) {
        source = expanded.source;
        // The preset may set `dir` too.
        if (/\bdir["']?\s*[:,}]/.test(stripComments(source))) return "outside";
        files.push(...expanded.files.map((module) => posix.join(directory, module)));
      }
    }
    if (!config || !config.complete || config.hasProjects || !config.includes.length || unsupportedRoot(source, "vitest")) return;
    const ast = ts.createSourceFile("config.ts", source, ts.ScriptTarget.Latest, true);
    const root = staticVitestRootObject(ast, { readModule });
    const testProperty = root?.properties.find((property) => projectPropertyName(property) === "test");
    const test = testProperty && ts.isPropertyAssignment(testProperty) ? unwrapConfigExpression(testProperty.initializer) : undefined;
    const options = objectProperties(test);
    const declaredName = options?.get("name");
    name = declaredName && staticLiteralString(declaredName, uniqueTopLevelConstants(ast));
    // Any other name cannot be given to --project. A spread could hold one too.
    if (declaredName && !name || testProperty && !options) return;
    includes = config.includes;
    excludes = config.excludeGlobs;
    runtimeSelectionSafe = Boolean(root && objectProperties(root)) && !runtimeIsolationUnsafe(source)
      && [...options?.keys() ?? []].every((key) => PER_FILE_TEST_OPTIONS.has(key));
  }
  if (!name) {
    try { name = (JSON.parse(readFileSync(join(full, "package.json"), "utf8")) as { name?: string }).name; } catch { /* the directory names it */ }
    if (typeof name !== "string" || !name) name = posix.basename(directory || resolve(repoPath).replaceAll("\\", "/"));
  }
  if (!/^[\w@][\w@./-]*$/.test(name)) return;
  const under = (glob: string): string => directory ? posix.normalize(`${directory}/${glob}`) : glob;
  const own = (glob: string): boolean => !directory ? !glob.split("/").includes("..") : glob.startsWith(`${directory}/`);
  includes = includes.map(under);
  if (!includes.every(own)) return "outside";
  excludes = excludes.map(under).filter(own);
  return { name, includes, ...(excludes.length ? { excludes } : {}), runtimeSelectionSafe };
}

interface HelperProjectDiscovery {
  projects: TestRunnerConfig["projects"];
  errors: { directory: string; message: string }[];
  range: readonly [number, number];
}

interface LocalProjectHelper {
  defaultIncludes?: string[];
  defaultExcludeKnown: boolean;
}

function projectPropertyName(property: ts.ObjectLiteralElementLike): string | undefined {
  if (!property.name || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) return;
  return property.name.text;
}

function objectProperties(node: ts.Node | undefined): Map<string, ts.Expression> | undefined {
  if (!node || !ts.isObjectLiteralExpression(node)) return;
  const values = new Map<string, ts.Expression>();
  for (const property of node.properties) {
    const name = projectPropertyName(property);
    const value = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
    if (!name || !value || values.has(name)) return;
    values.set(name, value);
  }
  return values;
}

/** `test` options that decide which files are tests, or where they are looked for. */
const VITEST_DISCOVERY_OPTIONS = new Set(["include", "exclude", "includeSource", "projects", "workspace", "dir", "root", "typecheck", "name", "extends"]);

/**
 * Whether a spread inside `test` can only add options that leave the set of test files alone:
 * an object literal, or a conditional whose branches are object literals, with literal keys none of
 * which is a discovery option. Effect adds `testNamePattern` this way (#418); a name filter runs within
 * files, so a subset of files under it runs exactly as the full suite would.
 */
function spreadKeepsDiscovery(value: ts.Expression): boolean {
  const expression = unwrapConfigExpression(value);
  if (ts.isConditionalExpression(expression)) return spreadKeepsDiscovery(expression.whenTrue) && spreadKeepsDiscovery(expression.whenFalse);
  if (!ts.isObjectLiteralExpression(expression)) return false;
  return expression.properties.every((property) => {
    if (ts.isSpreadAssignment(property)) return spreadKeepsDiscovery(property.expression);
    const name = projectPropertyName(property);
    return name !== undefined && !VITEST_DISCOVERY_OPTIONS.has(name);
  });
}

/** objectProperties() for a `test` block, skipping spreads that spreadKeepsDiscovery() accepts. */
function testOptionProperties(node: ts.Node | undefined, bases: ReadonlyMap<string, BaseConfig> = new Map()): Map<string, ts.Expression> | undefined {
  if (!node || !ts.isObjectLiteralExpression(node)) return;
  const values = new Map<string, ts.Expression>();
  const inherited = new Set<string>();
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) {
      // `...baseConfig.test` from a sibling config: its options are inherited, so a discovery option it
      // sets must be overridden here, where it is read (#405: Sanity's fuzz config).
      const base = baseChain(property.expression, bases, ["test"]);
      if (base) {
        const baseTestValue = base.props.get("test");
        const baseTest = baseTestValue ? testOptionProperties(unwrapConfigExpression(baseTestValue)) : new Map<string, ts.Expression>();
        if (!baseTest) return;
        for (const key of baseTest.keys()) inherited.add(key);
        continue;
      }
      if (!spreadKeepsDiscovery(property.expression)) return;
      continue;
    }
    const name = projectPropertyName(property);
    const value = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
    if (!name || !value || values.has(name)) return;
    values.set(name, value);
  }
  for (const key of inherited) if (VITEST_DISCOVERY_OPTIONS.has(key) && !values.has(key)) return;
  return values;
}

/** A sibling config a root `...baseConfig` spread brought in: its root options, read statically. */
interface BaseConfig { props: Map<string, ts.Expression> }

/** The base config named by `base.a.b` (optional chaining allowed) for exactly these property names. */
function baseChain(value: ts.Expression, bases: ReadonlyMap<string, BaseConfig>, names: readonly string[]): BaseConfig | undefined {
  let expression = unwrapConfigExpression(value);
  for (let index = names.length - 1; index >= 0; index -= 1) {
    if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== names[index]) return;
    expression = unwrapConfigExpression(expression.expression);
  }
  return ts.isIdentifier(expression) ? bases.get(expression.text) : undefined;
}

/** `base.test?.exclude?.filter(...)`: some of the sibling's own excludes, so reading none selects at least as much. */
function isFilteredBaseExclude(value: ts.Expression, bases: ReadonlyMap<string, BaseConfig>): boolean {
  const call = unwrapConfigExpression(value);
  if (!ts.isCallExpression(call)) return false;
  const callee = unwrapConfigExpression(call.expression);
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "filter" && baseChain(callee.expression, bases, ["test", "exclude"]) !== undefined;
}

function unwrapConfigExpression(value: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value)) value = value.expression;
  return value;
}

/** A module a Vitest config imports, read without executing it (#405). */
export interface ConfigModule { source: string; /** File name, for a `./sibling`. */ file?: string }
/** Reads the module a config names; relative to the config's own directory. */
export type ConfigModuleReader = (specifier: string) => ConfigModule | undefined;
interface VitestReadContext { readModule?: ConfigModuleReader; /** Read Astro's `getViteConfig` as a wrapper. */ astro?: boolean }

/** `param.a.b` or `param?.a?.b`, spelled with exactly these property names. */
function isParameterChain(value: ts.Expression, parameter: string, names: readonly string[]): boolean {
  let expression = unwrapConfigExpression(value);
  for (let index = names.length - 1; index >= 0; index -= 1) {
    if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== names[index]) return false;
    expression = unwrapConfigExpression(expression.expression);
  }
  return ts.isIdentifier(expression) && expression.text === parameter;
}

/** An `exclude` array that still contains the caller's own `exclude` (`[...defaults, ...(config?.test?.exclude || [])]`). */
function keepsCallerExclude(value: ts.Expression, parameter: string, names: readonly string[]): boolean {
  const array = unwrapConfigExpression(value);
  if (!ts.isArrayLiteralExpression(array)) return false;
  return array.elements.some((element) => {
    if (!ts.isSpreadElement(element)) return false;
    let inner = unwrapConfigExpression(element.expression);
    if (ts.isBinaryExpression(inner) && (inner.operatorToken.kind === ts.SyntaxKind.BarBarToken || inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) inner = unwrapConfigExpression(inner.left);
    return isParameterChain(inner, parameter, names);
  });
}

/**
 * Whether an imported `defineConfig` helper only passes the caller's config through to Vitest's own
 * `defineConfig`. It may add `test` options that do not decide which files are tests, and extra
 * `exclude` entries beside the caller's own (an exclude only removes files, so reading the caller's list
 * alone selects at least as much). Any other root key, discovery option or shape keeps the config
 * conservative (#405: Sanity's `@repo/test-config/vitest`).
 */
function helperKeepsDiscovery(source: string, exportName: string): boolean {
  const ast = ts.createSourceFile("helper.mjs", source, ts.ScriptTarget.Latest, true);
  const vitestNamespaces = new Set<string>();
  const vitestDefineNames = new Set<string>();
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== "vitest/config" && statement.moduleSpecifier.text !== "vite") continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) vitestNamespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) if ((element.propertyName ?? element.name).text === "defineConfig") vitestDefineNames.add(element.name.text);
  }
  let fn: ts.FunctionLikeDeclaration | undefined;
  for (const statement of ast.statements) {
    const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === exportName) fn = statement;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer && unwrapConfigExpression(declaration.initializer);
        if (ts.isIdentifier(declaration.name) && declaration.name.text === exportName && init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) fn = init;
      }
    }
  }
  if (!fn || !fn.body || fn.parameters.length !== 1 || !ts.isIdentifier(fn.parameters[0]!.name)) return false;
  const parameter = fn.parameters[0]!.name.text;
  let returned: ts.Expression | undefined;
  if (ts.isBlock(fn.body)) {
    const statements = fn.body.statements;
    const last = statements[statements.length - 1];
    if (!last || !ts.isReturnStatement(last) || !last.expression || !statements.slice(0, -1).every((statement) => ts.isVariableStatement(statement))) return false;
    returned = last.expression;
  } else returned = fn.body;
  const call = unwrapConfigExpression(returned);
  if (!ts.isCallExpression(call) || call.arguments.length !== 1) return false;
  const callee = unwrapConfigExpression(call.expression);
  const calleeOk = (ts.isIdentifier(callee) && vitestDefineNames.has(callee.text))
    || (ts.isPropertyAccessExpression(callee) && callee.name.text === "defineConfig" && ts.isIdentifier(callee.expression) && vitestNamespaces.has(callee.expression.text));
  const root = unwrapConfigExpression(call.arguments[0]!);
  if (!calleeOk || !ts.isObjectLiteralExpression(root)) return false;
  let sawTest = false;
  for (const property of root.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = unwrapConfigExpression(property.expression);
      if (!ts.isIdentifier(spread) || spread.text !== parameter) return false;
      continue;
    }
    if (projectPropertyName(property) !== "test" || !ts.isPropertyAssignment(property) || sawTest) return false;
    sawTest = true;
    const test = unwrapConfigExpression(property.initializer);
    if (!ts.isObjectLiteralExpression(test)) return false;
    for (const option of test.properties) {
      if (ts.isSpreadAssignment(option)) {
        if (!isParameterChain(option.expression, parameter, ["test"])) return false;
        continue;
      }
      const name = projectPropertyName(option);
      if (!name || !ts.isPropertyAssignment(option)) return false;
      if (name === "exclude") {
        if (!keepsCallerExclude(option.initializer, parameter, ["test", "exclude"])) return false;
      } else if (name === "typecheck") {
        const typecheck = unwrapConfigExpression(option.initializer);
        if (!ts.isObjectLiteralExpression(typecheck)) return false;
        for (const field of typecheck.properties) {
          if (ts.isSpreadAssignment(field)) {
            if (!isParameterChain(field.expression, parameter, ["test", "typecheck"])) return false;
          } else if (projectPropertyName(field) !== "exclude" || !ts.isPropertyAssignment(field) || !keepsCallerExclude(field.initializer, parameter, ["test", "typecheck", "exclude"])) return false;
        }
      } else if (VITEST_DISCOVERY_OPTIONS.has(name)) return false;
    }
  }
  return sawTest;
}

/** Whether `astro.config.*` may hold Vitest options; true when it cannot be looked for. */
function astroConfigNamesTests(context: VitestReadContext): boolean {
  if (!context.readModule) return true;
  const config = context.readModule("./astro.config");
  return config !== undefined && /\btest\b["'\]]*\s*[:,(}]/.test(stripComments(config.source));
}

/** The second argument of `getViteConfig`: Astro options that leave Vite's alone. */
function isPlainAstroConfig(value: ts.Expression): boolean {
  const object = unwrapConfigExpression(value);
  return ts.isObjectLiteralExpression(object) && object.properties.every((property) => {
    const name = ts.isSpreadAssignment(property) ? undefined : projectPropertyName(property);
    return name !== undefined && name !== "vite" && name !== "configFile" && name !== "root";
  });
}

function staticVitestConfigWrappers(ast: ts.SourceFile, context?: VitestReadContext): Set<string> {
  const wrappers = new Set<string>();
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    // Astro's documented Vitest setup (#585): `getViteConfig` merges this object with the Astro project's own
    // Vite settings, which add to the suite only when they have a `test` block.
    if (module === "astro/config") {
      if (context?.astro && !astroConfigNamesTests(context)) {
        for (const element of bindings.elements) if ((element.propertyName ?? element.name).text === "getViteConfig") wrappers.add(element.name.text);
      }
      continue;
    }
    if (module !== "vitest/config" && module !== "vite") {
      // A workspace helper that wraps Vitest's `defineConfig` is read like it, once its source shows it
      // only passes the config through.
      const imported = bindings.elements.filter((element) => (element.propertyName ?? element.name).text === "defineConfig");
      const helper = imported.length > 0 ? context?.readModule?.(module) : undefined;
      if (helper && helperKeepsDiscovery(helper.source, "defineConfig")) for (const element of imported) wrappers.add(element.name.text);
      continue;
    }
    for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === "defineConfig") wrappers.add(element.name.text);
    }
  }
  return wrappers;
}

/** String constants a config imports from a `./sibling` or workspace package module that exports them as literals
 * (`FUZZ_TESTS`; Formbricks' `FIXTURE_DIR_EXCLUDE`, #610). The reader resolves no other package. */
function importedStringConstants(ast: ts.SourceFile, context: VitestReadContext | undefined): Map<string, ts.Expression> {
  const imported = new Map<string, ts.Expression>();
  if (!context?.readModule) return imported;
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const module = context.readModule(statement.moduleSpecifier.text);
    if (!module) continue;
    const sibling = ts.createSourceFile("sibling.mts", module.source, ts.ScriptTarget.Latest, true);
    const constants = uniqueTopLevelConstants(sibling);
    const exported = new Set<string>();
    for (const statementInSibling of sibling.statements) {
      if (ts.isVariableStatement(statementInSibling) && ts.getModifiers(statementInSibling)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
        for (const declaration of statementInSibling.declarationList.declarations) if (ts.isIdentifier(declaration.name)) exported.add(declaration.name.text);
      }
    }
    for (const element of bindings.elements) {
      const name = (element.propertyName ?? element.name).text;
      const initializer = exported.has(name) ? constants.get(name) : undefined;
      const literal = initializer && staticLiteralString(initializer, constants);
      if (literal !== undefined) imported.set(element.name.text, ts.factory.createStringLiteral(literal));
    }
  }
  return imported;
}

const VITEST_CONFIG_TRANSFORM_FIELDS = new Set(["extends"]);

/** Vitest's documented default `typecheck.include`. */
export const VITEST_TYPECHECK_DEFAULT_INCLUDE = "**/*.{test,spec}-d.?(c|m)[jt]s?(x)";

/**
 * The bare `workflow()` call from `@workflow/vitest` in a `plugins` array (#610). Its source (5.0.2 and
 * 5.0.29) adds a global setup and a setup file and leaves `include` alone. The global setup compiles every
 * workflow in the package, which a test may then look up by name, hence `loadsWholePackage`. Options
 * can point it at another directory, so a call with any stays conservative.
 */
function workflowPluginCall(plugins: ts.Expression, ast: ts.SourceFile): ts.Expression | undefined {
  const imported = ast.statements.some((statement) => ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
    && statement.moduleSpecifier.text === "@workflow/vitest" && statement.importClause?.namedBindings !== undefined
    && ts.isNamedImports(statement.importClause.namedBindings)
    && statement.importClause.namedBindings.elements.some((element) => element.name.text === "workflow" && element.propertyName === undefined));
  const list = unwrapConfigExpression(plugins);
  if (!imported || !ts.isArrayLiteralExpression(list)) return undefined;
  return list.elements.find((element) => ts.isCallExpression(element) && element.arguments.length === 0
    && ts.isIdentifier(element.expression) && element.expression.text === "workflow");
}

/**
 * Whether a `plugins` value may change which files are tests. A plugin's `config` hook can rewrite
 * `test.include`, and Storybook's Vitest plugin does exactly that, so anything imported from a module
 * whose name mentions Storybook or Vitest keeps the config conservative. Other plugins (React, PandaCSS,
 * a repository's own build transform) shape how files load, not which files run (#417: stagehand's
 * local decorator plugin and nuqs's in-file resolver plugin blocked every commit).
 */
function pluginsMayConfigureTests(value: ts.Expression, ast: ts.SourceFile, allowWorkflow = false): boolean {
  const workflow = allowWorkflow ? workflowPluginCall(value, ast) : undefined;
  const testModules = new Set<string>();
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !/storybook|vitest/i.test(statement.moduleSpecifier.text)) continue;
    // Chromatic's Vitest plugin appends a setup file and a reporter; it does not touch `include` (#405).
    if (/^@chromatic-com\/vitest(?:\/|$)/.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause?.name) testModules.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) testModules.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) testModules.add(element.name.text);
  }
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (workflow !== undefined && workflow === node) return;
    if (ts.isIdentifier(node) && testModules.has(node.text)) { found = true; return; }
    ts.forEachChild(node, visit);
  };
  visit(value);
  return found;
}

/** Plugins whose hooks leave Vitest's `test` options alone: path aliases and JSX transforms. */
const HARMLESS_PLUGIN_MODULES = new Set(["vite-tsconfig-paths", "@vitejs/plugin-react", "@vitejs/plugin-react-swc"]);
/** Fields of a project's resolved config that say how files run, not which files are tests. */
const RUN_CONFIG_FIELDS = new Set(["isolate", "watch", "maxWorkers"]);

/**
 * Whether every entry of a `plugins` array is known to leave test discovery alone (#610, Formbricks): a call of a
 * plugin above, or a plugin object exported by a `./sibling` whose only hook is a `configureVitest` that does
 * nothing with what it is given but read run settings and assign `isolate`.
 */
function pluginsKeepDiscovery(value: ts.Expression, ast: ts.SourceFile, readModule: ConfigModuleReader | undefined): boolean {
  const list = unwrapConfigExpression(value);
  if (!ts.isArrayLiteralExpression(list)) return false;
  const imported = new Map<string, { module: string; name: string }>();
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    if (statement.importClause?.name) imported.set(statement.importClause.name.text, { module, name: "default" });
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) imported.set(element.name.text, { module, name: (element.propertyName ?? element.name).text });
  }
  return list.elements.every((element) => {
    const plugin = unwrapConfigExpression(element);
    if (ts.isCallExpression(plugin)) {
      const source = ts.isIdentifier(plugin.expression) ? imported.get(plugin.expression.text) : undefined;
      return source?.name === "default" && HARMLESS_PLUGIN_MODULES.has(source.module);
    }
    const source = ts.isIdentifier(plugin) ? imported.get(plugin.text) : undefined;
    const module = source?.module.startsWith("./") ? readModule?.(source.module) : undefined;
    return module !== undefined && onlySetsIsolation(module.source, source!.name);
  });
}

/** Whether `name` in this module is a plugin object that can only change `isolate`; see pluginsKeepDiscovery. */
function onlySetsIsolation(source: string, name: string): boolean {
  const ast = ts.createSourceFile("plugin.mts", source, ts.ScriptTarget.Latest, true);
  const declaration = ast.statements.flatMap((statement) => ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
    && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ? [...statement.declarationList.declarations] : [])
    .find((item) => ts.isIdentifier(item.name) && item.name.text === name);
  const plugin = declaration?.initializer && unwrapConfigExpression(declaration.initializer);
  // Another mention in the module could add a hook to the object.
  if (!plugin || !ts.isObjectLiteralExpression(plugin) || identifierReferences(ast, name) !== 1) return false;
  return plugin.properties.every((property) => {
    const key = property.name && ts.isIdentifier(property.name) ? property.name.text : undefined;
    if (key === "name") return ts.isPropertyAssignment(property) && ts.isStringLiteral(property.initializer);
    if (key !== "configureVitest") return false;
    const hook = ts.isMethodDeclaration(property) ? property : ts.isPropertyAssignment(property) ? unwrapConfigExpression(property.initializer) : undefined;
    if (!hook || !(ts.isMethodDeclaration(hook) || ts.isArrowFunction(hook) || ts.isFunctionExpression(hook)) || !hook.body) return false;
    const given = hook.parameters[0]?.name;
    if (hook.parameters.length > 1) return false;
    if (!given) return !/\b(?:arguments|this)\b/.test(hook.body.getText(ast));
    if (!ts.isObjectBindingPattern(given) || given.elements.some((element) => element.propertyName || element.dotDotDotToken || element.initializer || !ts.isIdentifier(element.name))) return false;
    const names = new Set(given.elements.map((element) => (element.name as ts.Identifier).text));
    let safe = true;
    const visit = (node: ts.Node): void => {
      if (!safe || ts.isTypeNode(node)) return;
      if (node.kind === ts.SyntaxKind.ThisKeyword || ts.isIdentifier(node) && node.text === "arguments") { safe = false; return; }
      if (ts.isIdentifier(node) && names.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        // Only `project.config.isolate` and the like: anything wider could reach `include`.
        const config = node.parent;
        const field = config.parent;
        safe = ts.isPropertyAccessExpression(config) && config.expression === node && config.name.text === "config"
          && ts.isPropertyAccessExpression(field) && field.expression === config && RUN_CONFIG_FIELDS.has(field.name.text)
          && !(ts.isBinaryExpression(field.parent) && field.parent.left === field && field.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
            && field.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment && field.name.text !== "isolate");
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(hook.body);
    return safe;
  });
}

interface StaticVitestConfig extends ExtractedTestPatterns {
  /** The documented default include is known for this direct static config. */
  implicitInclude: boolean;
  /** The direct `test` object names projects, whose dedicated parser must prove them separately. */
  hasProjects: boolean;
  hasPlugins?: boolean;
}

function uniqueTopLevelConstants(ast: ts.SourceFile): Map<string, ts.Expression> {
  const values = new Map<string, ts.Expression>();
  const declared = new Set<string>();
  const duplicate = new Set<string>();
  for (const statement of ast.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      const name = declaration.name.text;
      if (declared.has(name)) {
        duplicate.add(name);
        values.delete(name);
        continue;
      }
      declared.add(name);
      if (declaration.initializer) values.set(name, declaration.initializer);
    }
  }
  for (const name of duplicate) values.delete(name);
  // A binding the file writes to or calls a method on (`patterns.push(...)`, `config.test.include = ...`)
  // may not hold what its initializer says, so it is not a constant here.
  const mutated = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && values.has(node.text)) {
      const parent = node.parent;
      const written = (ts.isPropertyAccessExpression(parent) && parent.expression === node)
        || (ts.isElementAccessExpression(parent) && parent.expression === node)
        || (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
        || ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent);
      if (written) mutated.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  for (const name of mutated) values.delete(name);
  return values;
}

function vitestConfigDefaultNames(ast: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== "vitest/config") continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === "configDefaults") names.add(element.name.text);
    }
  }
  return names;
}

/** How many identifiers in the file spell `name` (a declaration and each use). */
function identifierReferences(ast: ts.SourceFile, name: string): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return count;
}

function staticVitestRootObject(ast: ts.SourceFile, context?: VitestReadContext): ts.ObjectLiteralExpression | undefined {
  const moduleExports = (node: ts.Expression): boolean => (ts.isPropertyAccessExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === "module" && node.name.text === "exports")
    || (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "module"
      && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === "exports");
  const exports = ast.statements.flatMap((statement): ts.Expression[] => {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) return [statement.expression];
    if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)
      && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && moduleExports(statement.expression.left)) return [statement.expression.right];
    return [];
  });
  if (exports.length !== 1) return;
  const wrappers = staticVitestConfigWrappers(ast, context);
  const astroWrappers = new Set(ast.statements.flatMap((statement) => ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)
    && statement.moduleSpecifier.text === "astro/config" && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)
    ? statement.importClause.namedBindings.elements.map((element) => element.name.text) : []));
  const constants = uniqueTopLevelConstants(ast);
  const resolve = (expression: ts.Expression, seen = new Set<string>()): ts.ObjectLiteralExpression | undefined => {
    const value = unwrapConfigExpression(expression);
    if (ts.isObjectLiteralExpression(value)) return value;
    // `const config = defineConfig({...}); export default config` (nuqs, #417). Only when nothing else
    // in the file names the binding: `config.test.include = [...]` would rewrite what was read.
    if (ts.isIdentifier(value) && !seen.has(value.text) && identifierReferences(ast, value.text) === 2) {
      const constant = constants.get(value.text);
      return constant ? resolve(constant, new Set([...seen, value.text])) : undefined;
    }
    if (!ts.isCallExpression(value) || !ts.isIdentifier(value.expression) || !wrappers.has(value.expression.text)) return;
    if (value.arguments.length !== 1 && !(value.arguments.length === 2 && astroWrappers.has(value.expression.text) && isPlainAstroConfig(value.arguments[1]!))) return;
    const argument = unwrapConfigExpression(value.arguments[0]!);
    return ts.isObjectLiteralExpression(argument) ? argument : undefined;
  };
  return resolve(exports[0]!);
}

function staticLiteralString(value: ts.Expression, constants: ReadonlyMap<string, ts.Expression>, seen = new Set<string>()): string | undefined {
  const expression = unwrapConfigExpression(value);
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
  if (ts.isTemplateExpression(expression)) {
    let text = expression.head.text;
    for (const span of expression.templateSpans) {
      const part = staticLiteralString(span.expression, constants, seen);
      if (part === undefined) return;
      text += part + span.literal.text;
    }
    return text;
  }
  if (!ts.isIdentifier(expression) || seen.has(expression.text)) return;
  const constant = constants.get(expression.text);
  if (!constant) return;
  seen.add(expression.text);
  const literal = staticLiteralString(constant, constants, seen);
  seen.delete(expression.text);
  return literal;
}

function isVitestDefaultExclude(value: ts.Expression, defaultNames: ReadonlySet<string>): boolean {
  const expression = unwrapConfigExpression(value);
  return ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)
    && defaultNames.has(expression.expression.text) && expression.name.text === "exclude";
}

/**
 * The literal globs of an array, following unmutated top-level const arrays by name (Effect's
 * `include: effectIsolatedTests`, #418). `allowVitestDefaultExclude` marks an exclude list: there a
 * `cond ? [...] : [...]` spread contributes only the globs both branches share, because excluding
 * fewer files than the runner does only ever selects more.
 */
function staticGlobArray(
  value: ts.Expression,
  constants: ReadonlyMap<string, ts.Expression>,
  defaultNames: ReadonlySet<string>,
  allowVitestDefaultExclude: boolean,
  seen: ReadonlySet<string> = new Set(),
): string[] | undefined {
  const expression = unwrapConfigExpression(value);
  if (allowVitestDefaultExclude && isVitestDefaultExclude(expression, defaultNames)) return [];
  if (ts.isIdentifier(expression)) {
    const constant = constants.get(expression.text);
    return constant && !seen.has(expression.text)
      ? staticGlobArray(constant, constants, defaultNames, allowVitestDefaultExclude, new Set([...seen, expression.text]))
      : undefined;
  }
  if (allowVitestDefaultExclude && ts.isConditionalExpression(expression)) {
    const whenTrue = staticGlobArray(expression.whenTrue, constants, defaultNames, true, seen);
    const whenFalse = staticGlobArray(expression.whenFalse, constants, defaultNames, true, seen);
    if (!whenTrue || !whenFalse) return;
    const shared = new Set(whenFalse);
    return whenTrue.filter((glob) => shared.has(glob));
  }
  if (!ts.isArrayLiteralExpression(expression)) return;
  const values: string[] = [];
  for (const element of expression.elements) {
    if (ts.isSpreadElement(element)) {
      const spread = staticGlobArray(element.expression, constants, defaultNames, allowVitestDefaultExclude, seen);
      if (!spread) return;
      values.push(...spread);
      continue;
    }
    const literal = staticLiteralString(element, constants);
    if (literal === undefined) return;
    values.push(literal);
  }
  return values;
}

/**
 * The root options of a config. A `...baseConfig` spread is accepted when `baseConfig` is the default
 * export of a `./sibling` config that reads statically; its own `test` block is only inherited through
 * `...baseConfig.test` inside this one's `test` (#405: Sanity's fuzz config), never replaced silently.
 */
function rootConfigProperties(
  root: ts.ObjectLiteralExpression | undefined,
  ast: ts.SourceFile,
  context: VitestReadContext,
  allowPlugins: boolean,
  bases: Map<string, BaseConfig>,
): Map<string, ts.Expression> | undefined {
  if (!root) return;
  const defaultImports = new Map<string, string>();
  for (const statement of ast.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause?.name) {
      defaultImports.set(statement.importClause.name.text, statement.moduleSpecifier.text);
    }
  }
  const values = new Map<string, ts.Expression>();
  for (const property of root.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = unwrapConfigExpression(property.expression);
      const specifier = ts.isIdentifier(spread) ? defaultImports.get(spread.text) : undefined;
      const module = specifier?.startsWith("./") ? context.readModule?.(specifier) : undefined;
      if (!module || !ts.isIdentifier(spread)) return;
      const siblingAst = ts.createSourceFile("sibling.mts", module.source, ts.ScriptTarget.Latest, true);
      const props = objectProperties(staticVitestRootObject(siblingAst, context));
      if (!props || [...VITEST_CONFIG_TRANSFORM_FIELDS].some((field) => props.has(field))) return;
      if (props.has("plugins") && (!allowPlugins || pluginsMayConfigureTests(props.get("plugins")!, siblingAst))) return;
      bases.set(spread.text, { props });
      continue;
    }
    const name = projectPropertyName(property);
    const value = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
    if (!name || !value || values.has(name)) return;
    values.set(name, value);
  }
  return values;
}

/**
 * The files `test.typecheck` adds when it is enabled: Vitest's default `typecheck.include`, or the literal
 * one. An enabled flag that cannot be read counts as enabled, which only widens the universe.
 */
function typecheckIncludeGlobs(
  value: ts.Expression | undefined,
  bases: ReadonlyMap<string, BaseConfig>,
  constants: ReadonlyMap<string, ts.Expression>,
  defaultNames: ReadonlySet<string>,
): { globs: string[]; complete: boolean } {
  if (!value) return { globs: [], complete: true };
  const unreadable = { globs: [VITEST_TYPECHECK_DEFAULT_INCLUDE], complete: false };
  const object = unwrapConfigExpression(value);
  if (!ts.isObjectLiteralExpression(object)) return unreadable;
  const fields = new Map<string, ts.Expression>();
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) {
      const base = baseChain(property.expression, bases, ["test", "typecheck"]);
      const baseTest = base?.props.get("test");
      const baseTypecheck = baseTest && testOptionProperties(unwrapConfigExpression(baseTest))?.get("typecheck");
      const inherited = baseTypecheck ? objectProperties(unwrapConfigExpression(baseTypecheck)) : base ? new Map<string, ts.Expression>() : undefined;
      if (!inherited) return unreadable;
      for (const [key, field] of inherited) fields.set(key, field);
      continue;
    }
    const name = projectPropertyName(property);
    const field = ts.isPropertyAssignment(property) ? property.initializer : undefined;
    if (!name || !field) return unreadable;
    fields.set(name, field);
  }
  const enabled = fields.get("enabled");
  if (!enabled || enabled.kind === ts.SyntaxKind.FalseKeyword) return { globs: [], complete: true };
  const only = fields.get("only");
  if (only && only.kind !== ts.SyntaxKind.FalseKeyword) return unreadable;
  const include = fields.get("include");
  if (!include) return { globs: [VITEST_TYPECHECK_DEFAULT_INCLUDE], complete: true };
  const globs = staticGlobArray(include, constants, defaultNames, false);
  return globs ? { globs, complete: true } : unreadable;
}

/**
 * Reads only a direct exported Vitest config object (or Vitest/Vite's one-argument `defineConfig`)
 * and only its direct `test` options. This boundary is what makes a config declaration authoritative:
 * plugin options, callback return values and arbitrary wrappers can all rewrite test discovery.
 */
function staticVitestConfig(source: string, settings: { allowPlugins?: boolean; allowWorkflow?: boolean; readModule?: ConfigModuleReader } = {}): StaticVitestConfig | undefined {
  const ast = ts.createSourceFile("vitest.config.ts", source, ts.ScriptTarget.Latest, true);
  const context: VitestReadContext = { readModule: settings.readModule, astro: settings.allowPlugins === true };
  const constants = new Map([...importedStringConstants(ast, context), ...uniqueTopLevelConstants(ast)]);
  const root = staticVitestRootObject(ast, context);
  const bases = new Map<string, BaseConfig>();
  const config = rootConfigProperties(root, ast, context, settings.allowPlugins === true, bases);
  if (!config || [...VITEST_CONFIG_TRANSFORM_FIELDS].some(field => config.has(field))) return;
  // A dedicated vitest.config.* names its plugins for the test run; a vite.config.* is an app's build,
  // whose plugins stay conservative unless each one is known to leave the tests alone.
  if (config.has("plugins") && !pluginsKeepDiscovery(config.get("plugins")!, ast, settings.readModule)
    && (!settings.allowPlugins || pluginsMayConfigureTests(config.get("plugins")!, ast, settings.allowWorkflow))) return;
  const test = config.get("test");
  if (!test) {
    // A `test` block inherited from a base config is not evaluated here.
    if ([...bases.values()].some((base) => base.props.has("test"))) return;
    return {
      includes: [VITEST_DEFAULT_INCLUDE], includesComplete: true, excludeGlobs: [], ignoreRegexSources: [], roots: [], rootsComplete: true,
      declaresTests: true, complete: true, implicitInclude: true, hasProjects: false, hasPlugins: config.has("plugins"),
    };
  }
  const options = testOptionProperties(unwrapConfigExpression(test), bases);
  if (!options) return;
  const defaults = vitestConfigDefaultNames(ast);
  const hasInclude = options.has("include");
  const hasProjects = options.has("projects");
  const rawIncludes = hasInclude ? staticGlobArray(options.get("include")!, constants, defaults, false) : undefined;
  const excludeValue = options.get("exclude");
  const rawExcludes = !excludeValue || isFilteredBaseExclude(excludeValue, bases) ? [] : staticGlobArray(excludeValue, constants, defaults, true);
  const includesComplete = !hasInclude || rawIncludes !== undefined;
  const excludesComplete = rawExcludes !== undefined;
  const implicitInclude = !hasInclude && !hasProjects;
  // `test.dir` is what include and exclude globs are relative to. Without an include the conventional suite
  // stands for it anywhere, which is wider.
  const dirValue = hasProjects ? undefined : options.get("dir");
  const dirText = dirValue && staticLiteralString(dirValue, constants);
  const dir = dirText === undefined ? undefined : testDirectory(dirText);
  if (dirValue && dir === undefined && (hasInclude || rawExcludes === undefined || rawExcludes.length > 0)) return;
  const under = (glob: string): string => dir && !glob.startsWith("!") ? prefixProjectGlob(dir, glob) : glob;
  const raw = (rawIncludes ?? []).map((glob) => glob && under(glob));
  const typecheck = hasProjects ? { globs: [], complete: true } : typecheckIncludeGlobs(options.get("typecheck"), bases, constants, defaults);
  const includes = [...raw, ...typecheck.globs, ...(dir ? typecheck.globs.map(under) : [])].filter(value => value.length > 0 && !value.startsWith("!"));
  const complete = includesComplete && excludesComplete && typecheck.complete && (!hasInclude || includes.length > 0);
  return {
    includes: implicitInclude ? Array.from(new Set([VITEST_DEFAULT_INCLUDE, ...typecheck.globs])) : Array.from(new Set(includes)),
    includesComplete,
    excludeGlobs: Array.from(new Set((rawExcludes ?? []).filter(value => value.length > 0).map(under))),
    ignoreRegexSources: [],
    roots: [],
    rootsComplete: true,
    declaresTests: hasInclude || implicitInclude,
    complete,
    implicitInclude,
    hasProjects,
    hasPlugins: config.has("plugins"),
  };
}

/**
 * Vitest has a documented default `test.include`. A plain object config that neither provides an
 * include nor spreads unknown test options is therefore complete enough to model its default suite.
 * A direct call to an imported `defineConfig` helper is equally static; arbitrary wrappers and
 * callbacks, plugins and extended configs can transform the eventual test object, so they remain
 * conservative. Inline `test.projects` are handled by their dedicated parser instead.
 */
function hasStaticVitestImplicitInclude(config: StaticVitestConfig | undefined): boolean {
  return Boolean(config?.implicitInclude);
}

/**
 * The `test.include` globs written in a Vitest config that was not understood as a whole (a wrapper, a
 * callback, an unread glob), so its suite is assumed to be the conventional `.test.`/`.spec.` one.
 * Readable globs widen that assumption; one that is not could name any file, so `unread` keeps the full run.
 */
function partialVitestIncludes(source: string): { globs: string[]; unread: boolean; projects: boolean } {
  const ast = ts.createSourceFile("vitest.config.mts", source, ts.ScriptTarget.Latest, true);
  const constants = uniqueTopLevelConstants(ast);
  const defaultNames = vitestConfigDefaultNames(ast);
  const globs: string[] = [];
  const directories: Array<string | undefined> = [];
  let unread = false;
  let projects = false;
  const read = (value: ts.Expression): void => {
    const array = unwrapConfigExpression(value);
    const elements = ts.isArrayLiteralExpression(array) ? array.elements : undefined;
    for (const element of elements ?? [array]) {
      const spread = ts.isSpreadElement(element) ? unwrapConfigExpression(element.expression) : elements ? undefined : element;
      // `configDefaults.include` is the conventional suite itself.
      if (spread && ts.isPropertyAccessExpression(spread) && ts.isIdentifier(spread.expression)
        && defaultNames.has(spread.expression.text) && spread.name.text === "include") continue;
      const literal = spread ? undefined : staticLiteralString(element, constants);
      const found = spread ? staticGlobArray(spread, constants, defaultNames, false) : literal === undefined ? undefined : [literal];
      if (found) globs.push(...found.filter((glob) => glob && !glob.startsWith("!")));
      else unread = true;
    }
  };
  const visit = (node: ts.Node): void => {
    const name = ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) ? projectPropertyName(node) : undefined;
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && (name === "include" || name === "dir" || name === "projects")) {
      const value = ts.isPropertyAssignment(node) ? node.initializer : node.name;
      let owner: ts.Node = node.parent.parent;
      while (ts.isParenthesizedExpression(owner) || ts.isAsExpression(owner) || ts.isSatisfiesExpression(owner)) owner = owner.parent;
      if (ts.isPropertyAssignment(owner) && projectPropertyName(owner) === "test") {
        if (name === "include") read(value);
        else if (name === "projects") projects = true;
        else { const text = staticLiteralString(value, constants); directories.push(text === undefined ? undefined : testDirectory(text)); }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  // Which `test` block a directory governs is not worked out, so each glob is kept under every one of them.
  if (directories.includes(undefined) && globs.length) unread = true;
  const found = [...globs, ...directories.flatMap((directory) => directory ? globs.map((glob) => prefixProjectGlob(directory, glob)) : [])];
  return { globs: [...new Set(found)], unread, projects };
}

/** A literal `test.dir` as a repo-relative directory ("" is the root), or undefined when it leaves the package. */
function testDirectory(value: string): string | undefined {
  const path = posix.normalize(value.replaceAll("\\", "/")).replace(/\/+$/, "");
  if (path === "." || path === "") return "";
  return path.startsWith("/") || path === ".." || path.startsWith("../") || /^[A-Za-z]:/.test(path) ? undefined : path;
}

function safeProjectDirectory(value: ts.Expression | undefined): string | undefined {
  if (!value || !(ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value))) return;
  const normalized = value.text.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (/^[A-Za-z]:/.test(normalized) || normalized.startsWith("/") || normalized.split("/").some(part => !part || part === "..") || /[\r\n]/.test(normalized)) return;
  return normalized === "." ? "" : normalized;
}

function prefixProjectGlob(directory: string, glob: string): string {
  return directory ? `${directory}/${glob.replace(/^\.\//, "")}` : glob;
}

function helperDirectoryExpression(node: ts.Expression, parameter: string): boolean {
  const unwrap = (value: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value)) value = value.expression;
    return value;
  };
  const value = unwrap(node);
  if (ts.isIdentifier(value) && value.text === parameter) return true;
  const configDirectory = (candidate: ts.Expression) => {
    candidate = unwrap(candidate);
    return ts.isPropertyAccessExpression(candidate) && candidate.name.text === "dirname"
      && ts.isMetaProperty(candidate.expression) && candidate.expression.keywordToken === ts.SyntaxKind.ImportKeyword && candidate.expression.name.text === "meta";
  };
  if (!ts.isCallExpression(value) || value.arguments.length !== 2) return false;
  const callee = unwrap(value.expression);
  if (!(ts.isIdentifier(callee) && callee.text === "join") && !(ts.isPropertyAccessExpression(callee) && callee.name.text === "join")) return false;
  const parameterArgument = (argument: ts.Expression) => {
    const candidate = unwrap(argument);
    return ts.isIdentifier(candidate) && candidate.text === parameter;
  };
  return value.arguments.some(parameterArgument)
    && value.arguments.some(argument => configDirectory(argument));
}

/**
 * Reads the deliberately limited `...project("name", "directory", true, { ... })` shape used by
 * Effect. A helper is accepted only when its returned project is a `mergeConfig` result that proves
 * the call's name, directory, and config arguments all reach the runner config. Anything more
 * dynamic remains a fallback, but only for that literal directory.
 */
function helperProjects(source: string): HelperProjectDiscovery | undefined {
  const ast = ts.createSourceFile("config.ts", source, ts.ScriptTarget.Latest, true);
  const found: ts.Expression[] = [];
  const findProjects = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && projectPropertyName(node) === "projects" && ts.isObjectLiteralExpression(node.parent)
      && ts.isPropertyAssignment(node.parent.parent) && projectPropertyName(node.parent.parent) === "test") found.push(node.initializer);
    ts.forEachChild(node, findProjects);
  };
  findProjects(ast);
  if (found.length !== 1 || !ts.isArrayLiteralExpression(found[0]!)) return;
  const projectList = found[0]!;
  if (!projectList.elements.some(element => ts.isSpreadElement(element) && ts.isCallExpression(element.expression))) return;

  const constants = uniqueTopLevelConstants(ast);
  const defaults = vitestConfigDefaultNames(ast);
  const strings = (node: ts.Expression, exclude = false): string[] | undefined => staticGlobArray(node, constants, defaults, exclude);

  const unwrap = (value: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value)) value = value.expression;
    return value;
  };
  const identifier = (value: ts.Expression | undefined, name: string): boolean => {
    const candidate = value && unwrap(value);
    return Boolean(candidate && ts.isIdentifier(candidate) && candidate.text === name);
  };
  const returned = (statement: ts.Statement): ts.ReturnStatement | undefined => {
    if (ts.isReturnStatement(statement)) return statement;
    return ts.isBlock(statement) && statement.statements.length === 1 && ts.isReturnStatement(statement.statements[0]) ? statement.statements[0] : undefined;
  };
  const emptyArrayReturn = (statement: ts.Statement): boolean => {
    const value = returned(statement)?.expression;
    return Boolean(value && ts.isArrayLiteralExpression(value) && value.elements.length === 0);
  };
  const disabledGuard = (statement: ts.Statement, include: string): boolean => ts.isIfStatement(statement)
    && !statement.elseStatement
    && ts.isPrefixUnaryExpression(statement.expression)
    && statement.expression.operator === ts.SyntaxKind.ExclamationToken
    && identifier(statement.expression.operand, include)
    && emptyArrayReturn(statement.thenStatement);
  const projectTestProperty = (value: ts.Expression, project: string, property: string): boolean => {
    value = unwrap(value);
    if (!ts.isPropertyAccessExpression(value) || value.name.text !== property) return false;
    const test = unwrap(value.expression);
    return ts.isPropertyAccessExpression(test) && test.name.text === "test" && identifier(test.expression, project);
  };
  const mergeConfigNames = new Set<string>();
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== "vitest/config") continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      if ((binding.propertyName?.text ?? binding.name.text) === "mergeConfig") mergeConfigNames.add(binding.name.text);
    }
  }

  const helpers = new Map<string, LocalProjectHelper>();
  const registerHelper = (name: string, parameters: readonly ts.ParameterDeclaration[], body: ts.ConciseBody | undefined) => {
    const projectName = parameters[0]?.name;
    const directory = parameters[1]?.name;
    const include = parameters[2]?.name;
    const config = parameters[3]?.name;
    const configDefault = parameters[3]?.initializer;
    const parsedDefaultConfig = configDefault && objectProperties(configDefault);
    if (!body || !ts.isBlock(body) || !ts.isIdentifier(projectName) || !ts.isIdentifier(directory) || !ts.isIdentifier(include) || !ts.isIdentifier(config)
      || parameters[2]?.initializer?.kind !== ts.SyntaxKind.TrueKeyword || !parsedDefaultConfig || parsedDefaultConfig.size !== 0) return;
    let merged: string | undefined;
    let sawDisabledGuard = false;
    let sawReturn = false;
    let defaultIncludes: string[] | undefined;
    let defaultExcludeKnown = true;
    let invalid = false;

    for (const statement of body.statements) {
      if (disabledGuard(statement, include.text)) {
        if (sawDisabledGuard) invalid = true;
        sawDisabledGuard = true;
        continue;
      }
      if (ts.isVariableStatement(statement)) {
        if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0 || statement.declarationList.declarations.length !== 1) { invalid = true; continue; }
        const declaration = statement.declarationList.declarations[0]!;
        const value = declaration.initializer && unwrap(declaration.initializer);
        const callee = value && ts.isCallExpression(value) ? unwrap(value.expression) : undefined;
        if (!ts.isIdentifier(declaration.name) || !value || !ts.isCallExpression(value) || !callee || !ts.isIdentifier(callee)
          || !mergeConfigNames.has(callee.text) || value.arguments.length !== 2 || !identifier(value.arguments[1], config.text)) { invalid = true; continue; }
        const base = objectProperties(value.arguments[0]);
        const test = base && objectProperties(base.get("test"));
        const configuredName = test?.get("name");
        const configuredDirectory = test?.get("dir");
        if (!base || base.size !== 1 || !test || test.size !== 2 || !identifier(configuredName, projectName.text) || !configuredDirectory || !helperDirectoryExpression(configuredDirectory, directory.text)) { invalid = true; continue; }
        if (merged) { invalid = true; continue; }
        merged = declaration.name.text;
        continue;
      }
      if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
        const assignment = statement.expression;
        if (assignment.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionEqualsToken || !merged) { invalid = true; continue; }
        if (projectTestProperty(assignment.left, merged, "include")) {
          const value = strings(assignment.right);
          if (!value?.length || defaultIncludes) invalid = true;
          else defaultIncludes = value;
          continue;
        }
        if (projectTestProperty(assignment.left, merged, "exclude")) {
          if (!strings(assignment.right, true)) defaultExcludeKnown = false;
          continue;
        }
      }
      if (ts.isReturnStatement(statement)) {
        const value = statement.expression;
        const returnedProject = value && ts.isArrayLiteralExpression(value) ? value.elements[0] : undefined;
        if (!merged || !value || !ts.isArrayLiteralExpression(value) || value.elements.length !== 1 || !returnedProject || ts.isSpreadElement(returnedProject) || !identifier(returnedProject, merged) || sawReturn) invalid = true;
        else sawReturn = true;
        continue;
      }
      invalid = true;
    }
    if (invalid || !sawDisabledGuard || !sawReturn || !merged) return;
    helpers.set(name, {
      ...(defaultIncludes ? { defaultIncludes } : {}),
      defaultExcludeKnown,
    });
  };
  for (const statement of ast.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) registerHelper(statement.name.text, statement.parameters, statement.body);
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer || !(ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) continue;
      registerHelper(declaration.name.text, declaration.initializer.parameters, declaration.initializer.body);
    }
  }

  const inherited = objectProperties(projectList.parent.parent);
  const inheritedSafe = inherited && [...inherited.keys()].every(key => ["projects", "coverage", "setupFiles", "globalSetup", "isolate", "alias", "deps", "environment", "exclude", "globals", "server"].includes(key));
  const projects: NonNullable<TestRunnerConfig["projects"]> = [];
  const errors: { directory: string; message: string }[] = [];
  const unreadable = (directory: string) => errors.push({ directory, message: "Vitest project could not be statically read; full validation required" });

  for (const element of projectList.elements) {
    if (!ts.isSpreadElement(element) || !ts.isCallExpression(element.expression)) {
      unreadable("");
      continue;
    }
    const call = element.expression;
    if (!ts.isIdentifier(call.expression)) { unreadable(""); continue; }
    const helperName = call.expression.text;
    const directory = safeProjectDirectory(call.arguments[1]);
    if (!directory) { unreadable(""); continue; }
    const helper = helpers.get(helperName);
    if (!helper || call.arguments.length > 4) { unreadable(directory); continue; }
    const enabled = call.arguments[2];
    if (enabled?.kind === ts.SyntaxKind.FalseKeyword) continue;
    if (enabled && enabled.kind !== ts.SyntaxKind.TrueKeyword) { unreadable(directory); continue; }
    const projectName = call.arguments[0];
    const configuration = call.arguments[3];
    const top = configuration === undefined ? new Map<string, ts.Expression>() : objectProperties(configuration);
    const test = top?.has("test") ? objectProperties(top.get("test")) : new Map<string, ts.Expression>();
    if (!top || !test || !projectName || !ts.isStringLiteral(projectName)) { unreadable(directory); continue; }
    const configuredDirectory = test.has("dir") ? safeProjectDirectory(test.get("dir")) : directory;
    const configuredRoot = top.has("root") ? safeProjectDirectory(top.get("root")) : directory;
    if (configuredDirectory !== directory || configuredRoot !== directory) { unreadable(directory); continue; }
    const include = test.get("include");
    const includes = include ? strings(include) : helper.defaultIncludes;
    if (!includes?.length) { unreadable(directory); continue; }
    const exclude = test.get("exclude");
    const excludes = exclude ? strings(exclude, true) : [];
    const recognisedTestOptions = [...test.keys()].every(key => ["name", "dir", "include", "exclude", "environment", "isolate"].includes(key));
    const safeIsolation = !test.has("isolate") || test.get("isolate")!.kind === ts.SyntaxKind.TrueKeyword;
    if (projects.some(project => project.name === projectName.text)) { unreadable(directory); continue; }
    projects.push({
      name: projectName.text,
      includes: includes.map(glob => prefixProjectGlob(directory, glob)),
      ...(excludes?.length ? { excludes: excludes.map(glob => prefixProjectGlob(directory, glob)) } : {}),
      runtimeSelectionSafe: Boolean(inheritedSafe) && helper.defaultExcludeKnown && Boolean(excludes) && recognisedTestOptions && safeIsolation,
    });
  }
  return {
    projects: projects.length ? projects : null,
    errors,
    range: [projectList.getStart(ast), projectList.end],
  };
}

/** Vitest's own `test.include` default. */
export const VITEST_DEFAULT_INCLUDE = "**/*.{test,spec}.?(c|m)[jt]s?(x)";

export interface TestDiscovery {
  configs: TestRunnerConfig[];
  /**
   * The effective test universe: every config include, deduplicated, PLUS DEFAULT_TEST_PATTERNS
   * unless every discovered config declared its own globs and was fully understood - in which case
   * the repository has stated exactly what its runner executes (defect 17).
   */
  patterns: string[];
  /**
   * The defaults were dropped in favour of the repository own declaration.
   *
   * A caller that adds framework default includes on top MUST honour this, or it re-widens the
   * universe that was just narrowed and the fix does nothing.
   */
  replacedDefaults: boolean;
  excludeGlobs: string[];
  ignoreRegexSources: string[];
  roots: string[];
}

export const DEFAULT_TEST_PATTERNS: readonly string[] = [
  "**/*.test.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  "**/*.spec.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
];

const FAMILY_TOKENS: Record<string, TestFamily> = {
  test: "unit", spec: "unit", unit: "unit",
  snapshot: "snapshot", snap: "snapshot",
  e2e: "e2e",
  integration: "integration", int: "integration", it: "integration",
  bench: "benchmark", benchmark: "benchmark", perf: "benchmark",
};

/** Family of a test file from its filename token: `name.<token>.<ext>`. Undefined when the file has
 * no recognised token (then it is only a test if a config include says so; treated as "unit"). */
export function testFamilyOfPath(filePath: string): TestFamily | undefined {
  const base = filePath.slice(filePath.lastIndexOf("/") + 1);
  const parts = base.split(".");
  if (parts.length < 3) return undefined;
  const token = parts[parts.length - 2]!.toLowerCase();
  return FAMILY_TOKENS[token];
}

function familyOfConfigName(file: string): TestFamily | undefined {
  // vitest.<token>.config.ts / jest.<token>.config.js -> token; plain vitest.config.ts -> undefined
  const m = /^(?:vitest|jest)\.([a-z0-9-]+)\.config\./i.exec(file);
  if (!m) return undefined;
  const token = m[1]!.toLowerCase();
  if (token in FAMILY_TOKENS) return FAMILY_TOKENS[token];
  if (token.includes("e2e")) return "e2e";
  if (token.includes("snapshot")) return "snapshot";
  if (token.includes("integration")) return "integration";
  return undefined; // e.g. "web", "web-stress": family comes from each file's token instead
}

const CONFIG_NAME = /^(vitest|jest)(\.[a-z0-9-]+)?\.config\.(ts|mts|cts|js|mjs|cjs)$/i;
const JEST_DEFAULT_CONFIG_NAME = /^jest\.config\.(ts|mts|cts|js|mjs|cjs|json)$/i;
const JEST_JSON_CONFIG_NAME = /^jest(\.[a-z0-9-]+)?\.config\.json$/i;
const VITE_CONFIG_NAME = /^vite\.config\.(ts|mts|cts|js|mjs|cjs)$/i;
const VITEST_DEFAULT_CONFIG_NAME = /^vitest\.config\.(ts|mts|cts|js|mjs|cjs)$/i;

/**
 * Vitest reads `vite.config.*` when a directory has no `vitest.config.*`, so a `test` block there is the
 * default suite. Sentry's node-integration-tests (2026-11-09) names its tests only that way
 * (`include: ['./**\/test.ts']`), and DiffCI never saw them. A vite config without a `test` block is a
 * plain Vite build config: Vitest then uses its own defaults, which DiffCI already models, so it is left
 * alone rather than turning every Vite app's plugins into a discovery question. So is a `test` block DiffCI
 * cannot read whole (spread from a shared base, a computed include): reading part of it would narrow on
 * evidence that does not cover the suite, and the workspace blind-spot fallback already handles that case.
 */
function viteConfigDeclaresTests(source: string): boolean {
  const ast = ts.createSourceFile("vite.config.ts", source, ts.ScriptTarget.Latest, true);
  const test = objectProperties(staticVitestRootObject(ast))?.get("test");
  const options = test && objectProperties(unwrapConfigExpression(test));
  if (!options) return false;
  const include = options.get("include");
  if (!include) return true;
  const array = unwrapConfigExpression(include);
  return ts.isArrayLiteralExpression(array) && array.elements.length > 0
    && array.elements.every((element) => ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element));
}

/**
 * Lift string literals out of `include: [ ... ]` / `testMatch: [ ... ]` arrays. Tolerates spreads,
 * comments and conditional entries inside the array (their literals are lifted too - over-inclusion
 * only makes MORE files count as tests, never fewer). Also follows one level of indirection:
 * `include: someIdent` where `const someIdent = [ ... ]` is declared in the same file.
 */
/** Removes JS comments while leaving string literals untouched - a naive regex would eat the `/**\/`
 * inside a glob like `tests/**\/*.spec.ts`. */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  let quote: string | undefined;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && next !== undefined) { out += next; i += 2; continue; }
      if (ch === quote) quote = undefined;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; out += ch; i++; continue; }
    if (ch === "/" && next === "/") { while (i < source.length && source[i] !== "\n") i++; continue; }
    if (ch === "/" && next === "*") { const end = source.indexOf("*/", i + 2); i = end === -1 ? source.length : end + 2; continue; }
    out += ch;
    i++;
  }
  return out;
}

/** Blanks `coverage: { ... }` blocks: their `include` lists INSTRUMENTED SOURCE files, not tests, and
 * lifting them would mark every source file as a test (observed on deepseek-harness: +1,382 files). */
export function blankCoverageBlocks(source: string): string {
  let out = source;
  for (let guard = 0; guard < 32; guard++) {
    const m = /\bcoverage\s*:\s*\{/.exec(out);
    if (!m) break;
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < out.length; i++) {
      if (out[i] === "{") depth++;
      else if (out[i] === "}") { depth--; if (depth === 0) { close = i; break; } }
    }
    if (close === -1) break;
    out = out.slice(0, m.index) + " ".repeat(close + 1 - m.index) + out.slice(close + 1);
  }
  return out;
}

export function extractIncludeGlobs(source: string): string[] {
  const stripped = blankCoverageBlocks(stripComments(source));
  // Bracket-depth aware: returns the body of the array literal opening at `open` (index of "[").
  const arrayBodyAt = (open: number): string | undefined => {
    let depth = 0;
    for (let i = open; i < stripped.length; i++) {
      const ch = stripped[i];
      if (ch === "[") depth++;
      else if (ch === "]") { depth--; if (depth === 0) return stripped.slice(open + 1, i); }
    }
    return undefined;
  };
  const arrays = new Map<string, string>();
  for (const m of stripped.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\[/g)) {
    const body = arrayBodyAt(m.index + m[0].length - 1);
    if (body !== undefined) arrays.set(m[1]!, body);
  }
  const globs: string[] = [];
  const lift = (body: string) => { for (const s of body.matchAll(/['"`]([^'"`\n]+)['"`]/g)) globs.push(s[1]!); };
  for (const m of stripped.matchAll(/\b(?:include|testMatch)\s*:\s*(\[|([A-Za-z_$][\w$]*))/g)) {
    if (m[1] === "[") { const body = arrayBodyAt(m.index + m[0].length - 1); if (body !== undefined) lift(body); }
    else if (m[2] && arrays.has(m[2])) lift(arrays.get(m[2])!);
  }
  // Only keep things that look like file globs (contain a slash or a glob char) - drops e.g. env names
  return Array.from(new Set(globs.filter((g) => /[*/]/.test(g) && !g.startsWith("!"))));
}

/** A Jest config's declared globs with those of its `testRegex` added. */
function withRegexIncludes(extracted: ExtractedTestPatterns, regexIncludes: string[] | "unread" | undefined): ExtractedTestPatterns {
  return Array.isArray(regexIncludes)
    ? { ...extracted, includes: [...new Set([...extracted.includes, ...regexIncludes])], declaresTests: true }
    : extracted;
}

function scriptsInvoking(scripts: Record<string, string>, runner: "vitest" | "jest", configFile: string, isDefault: boolean): string[] {
  const result: string[] = [];
  for (const [name, cmd] of Object.entries(scripts)) {
    if (!new RegExp(`\\b${runner}\\b`).test(cmd)) continue;
    const cfg = /--config(?:=|\s+)(\S+)/.exec(cmd)?.[1];
    if (cfg ? cfg === configFile || cfg.endsWith(`/${configFile}`) : isDefault) result.push(name);
  }
  return result.sort();
}

const MODULE_EXTENSIONS = ["", ".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];

/** Reads a `./sibling` module next to a config; bare package names are not resolved here. */
export function relativeModuleReader(directory: string): ConfigModuleReader {
  return (specifier) => {
    if (!/^\.\/[\w.-]+$/.test(specifier)) return undefined;
    for (const extension of MODULE_EXTENSIONS) {
      const path = join(directory, specifier + extension);
      try {
        if (statSync(path).isFile()) return { source: readFileSync(path, "utf8"), file: posix.basename(specifier + extension) };
      } catch { /* try the next extension */ }
    }
    return undefined;
  };
}

/** Static discovery of test-runner configs at the repository root. Never throws; never executes. */
export function discoverTestRunnerConfigs(
  repoPath: string,
  scripts: Record<string, string> = {},
  options: { moduleReader?: (directory: string) => ConfigModuleReader } = {},
): TestDiscovery {
  const readModule = (options.moduleReader ?? relativeModuleReader)(repoPath);
  const configs: TestRunnerConfig[] = [];
  const unreadGlobReasons = new Map<TestRunnerConfig, string>();
  const pathProjectFiles = new Map<TestRunnerConfig, string[]>();
  /** Vite configs read in full despite their plugins. They block nothing, but still only add to the defaults. */
  const readWithPlugins = new Set<TestRunnerConfig>();
  const jestDefaults = new Map<TestRunnerConfig, JestDefaultSuite & { complete: boolean; conditional?: string[] }>();
  let entries: string[] = [];
  try { entries = existsSync(repoPath) ? readdirSync(repoPath) : []; } catch { entries = []; }
  const hasDefaultVitestConfig = entries.some((name) => VITEST_DEFAULT_CONFIG_NAME.test(name));
  let viteConfigTaken = false;
  // Jest reads package.json's `jest` settings when there is no default config file.
  const manifestJest = entries.some((name) => JEST_DEFAULT_CONFIG_NAME.test(name)) ? undefined : jsonJestSource(repoPath, "package.json");
  // Configs only a script names, under any name and in any folder.
  const scriptRunners = new Map<string, { runner: "vitest" | "jest"; scripts: string[] }>();
  for (const runner of ["jest", "vitest"] as const) {
    for (const [name, named] of scriptConfigs(scripts, runner)) {
      const known = !name.includes("/") && (CONFIG_NAME.test(name) || JEST_JSON_CONFIG_NAME.test(name) || !hasDefaultVitestConfig && VITE_CONFIG_NAME.test(name));
      if (name !== "package.json" && !known && !(runner === "vitest" && name.endsWith(".json"))) scriptRunners.set(name, { runner, scripts: named });
    }
  }
  for (const name of [...entries.sort().filter((entry) => !scriptRunners.has(entry)), ...[...scriptRunners.keys()].sort()]) {
    const manifest = name === "package.json" && manifestJest !== undefined;
    const scripted = scriptRunners.get(name);
    const json = !manifest && name.endsWith(".json") && (scripted || JEST_JSON_CONFIG_NAME.test(name));
    const m = manifest ? ["package.json", "jest"] : scripted ? [name, scripted.runner, name]
      : json ? ["", "jest", JEST_JSON_CONFIG_NAME.exec(name)![1]] : CONFIG_NAME.exec(name);
    const vite = !m && !hasDefaultVitestConfig && !viteConfigTaken && VITE_CONFIG_NAME.test(name);
    if (!m && !vite) continue;
    const full = join(repoPath, name);
    try { if (!statSync(full).isFile()) continue; } catch { continue; }
    let source = "";
    const settings = manifest ? manifestJest : json ? jsonJestSource(repoPath, name) : undefined;
    if (settings !== undefined) source = settings;
    else if (json) continue;
    else try { source = readFileSync(full, "utf8"); } catch { continue; }
    // Like JSON settings, a script's config that names no tests runs the conventional suite.
    if (scripted?.runner === "jest" && !/\btest(?:Match|Regex)\b/.test(stripComments(source))) continue;
    if (scripted?.runner === "vitest") {
      const declared = partialVitestIncludes(source);
      if (!declared.globs.length && !declared.unread && !declared.projects) continue;
    }
    if (vite && !viteConfigDeclaresTests(source)) continue;
    if (vite) viteConfigTaken = true;
    const runner = vite ? "vitest" : m![1]!.toLowerCase() as "vitest" | "jest";
    const isDefault = vite || m![2] === undefined;
    // Vitest cannot start with it, so it is a module other configs import.
    if (runner === "vitest" && !vite && !scripted && exportsNoConfig(source)) continue;
    const moduleReader = name.includes("/") ? (options.moduleReader ?? relativeModuleReader)(join(repoPath, posix.dirname(name))) : readModule;
    let staticVitest = runner === "vitest" ? staticVitestConfig(source, { allowPlugins: !vite, allowWorkflow: true, readModule: moduleReader }) : undefined;
    const loadsWholePackage = staticVitest !== undefined && /["']@workflow\/vitest["']/.test(source);
    let siblingFiles: string[] = [];
    if (runner === "vitest" && !staticVitest) {
      const expanded = expandVitestConfig(source, moduleReader);
      const read = expanded && staticVitestConfig(expanded.source, { allowPlugins: !vite, readModule: moduleReader });
      if (read) {
        staticVitest = read;
        source = expanded.source;
        siblingFiles = expanded.files.map((file) => posix.join(posix.dirname(name), file));
      }
    }
    // Generic extraction remains useful for Jest, but keys in a Vite plugin, callback or arbitrary
    // wrapper must never narrow a Vitest suite. Fall back to an explicitly incomplete declaration.
    // A vite config's literal includes may still WIDEN the universe (never authoritative): its plugins
    // are build plugins, and a test file the runner would not execute only costs compute.
    const helperProjectDiscovery = runner === "vitest" && staticVitest?.hasProjects ? helperProjects(source) : undefined;
    let discoveryError = unsupportedRoot(source, runner, helperProjectDiscovery?.range,
      runner === "vitest" && name.includes("/") ? posix.dirname(name) : undefined);
    // A Jest rootDir other than the config's own directory is modelled when it and every pattern that
    // depends on it is literal (#480); otherwise the blocker names what was not understood.
    const jestModel = runner === "jest" && (discoveryError || name.includes("/")) ? jestRootDirModel(repoPath, name, source) : undefined;
    if (jestModel) discoveryError = "error" in jestModel ? jestModel.error : undefined;
    const jestModelled = jestModel && !("error" in jestModel) ? jestModel : undefined;
    // The modelled globs are already repo-relative and fold in `roots`. Ignore patterns are dropped: they
    // can only narrow, and the root's were written against a rootDir the generic reader does not know.
    const regexIncludes = runner === "jest" && !jestModelled ? jestRegexIncludes(repoPath, source) : undefined;
    const extracted = jestModelled
      ? { includes: jestModelled.includes, includesComplete: true, excludeGlobs: [], ignoreRegexSources: [], roots: [], rootsComplete: true, declaresTests: true, complete: true }
      : runner === "vitest"
        ? staticVitest ?? { includes: vite ? extractIncludeGlobs(source) : [], includesComplete: false, excludeGlobs: [], ignoreRegexSources: [], roots: [], rootsComplete: false, declaresTests: false, complete: false }
        : withRegexIncludes(extractTestPatterns(source), regexIncludes);
    const partialIncludes = runner === "vitest" && !extracted.includesComplete && !staticVitest?.hasProjects
      ? partialVitestIncludes(source) : undefined;
    const unreadGlobs = runner === "jest"
      ? jestModelled ? undefined : unreadJestTestMatch(source, extracted.includesComplete)
        ?? (regexIncludes === "unread" ? "Jest testRegex is not a pattern DiffCI can read; full validation required" : undefined)
      : partialIncludes?.unread ? "Vitest test.include is not a list of literal globs; full validation required" : undefined;
    const named = runner === "vitest" && staticVitest?.hasProjects && !helperProjectDiscovery && !name.includes("/")
      ? pathProjects(repoPath, source, options.moduleReader ?? relativeModuleReader) : undefined;
    let projects = runner === "vitest" && staticVitest?.hasProjects ? helperProjectDiscovery?.projects ?? inlineProjects(source, readModule) : undefined;
    let pathsRead = false;
    if (named === null) projects = null;
    else if (named && projects) {
      const all = [...named.projects, ...projects];
      // Vitest refuses to start when two projects share a name.
      pathsRead = new Set(all.map((project) => project.name)).size === all.length;
      // With no readable project there is nothing to route to, but the errors still name every directory.
      projects = pathsRead && all.length ? all : null;
    }
    const projectErrors = [...(helperProjectDiscovery?.errors ?? []),
      // A workspace package with its own test script is planned from its own configuration, which reports what it cannot read.
      ...(named && pathsRead ? named.errors.filter(({ directory }) => !ownsTestScript(repoPath, directory)) : [])];
    // A missing Vitest include is not an unknown suite: Vitest documents one default glob. Only use it
    // for a statically plain configuration; projects have their own per-project universe.
    const implicitVitestInclude = runner === "vitest" && projects === undefined && hasStaticVitestImplicitInclude(staticVitest);
    const projectIncludes = Array.isArray(projects) && projects.length ? projects.flatMap(project => project.includes) : undefined;
    const includes = projectIncludes ?? (extracted.includes.length || partialIncludes?.globs.length
      ? [...new Set([...extracted.includes, ...(partialIncludes?.globs ?? [])])] : implicitVitestInclude ? [VITEST_DEFAULT_INCLUDE] : []);
    const declaresTests = projectIncludes?.length ? true : extracted.declaresTests || implicitVitestInclude;
    const projectsComplete = projects === undefined || projects !== null;
    // An unreadable exclude or ignore can only remove tests from a fully known include/root set.
    // Preserve that boundary, so an ambiguous named config blocks the tests it could run rather than
    // unrelated packages or suites. Unknown includes, roots, projects and runner roots remain global.
    const errorScopeIncludes = !discoveryError && !unreadGlobs && projects === undefined && !projectErrors.length
      && extracted.includesComplete && extracted.rootsComplete && includes.length > 0 ? includes : undefined;
    const understood = !discoveryError && !unreadGlobs && !projectErrors.length && projectsComplete
      // Path projects say nothing about tests outside them, so they never replace the conventional suite.
      && !named && declaresTests && extracted.complete && includes.length > 0;
    const vitePlugins = vite && staticVitest?.hasPlugins === true;
    configs.push({
      ...(discoveryError ? { discoveryError } : {}),
      ...(errorScopeIncludes ? { discoveryErrorIncludes: errorScopeIncludes } : {}),
      ...(projectErrors.length ? { projectDiscoveryErrors: projectErrors } : {}),
      ...(runner === "vitest" ? { projects } : {}),
      // These file names are not known as configuration elsewhere, so a change to one is reported here.
      ...(jestModelled?.inputs.length || named?.files.length || siblingFiles.length || json || scripted
        ? { inputs: [...(jestModelled?.inputs ?? []), ...(named?.files ?? []), ...siblingFiles, ...(json || scripted ? [name] : [])] } : {}),
      ...(runner === "vitest" && runtimeIsolationUnsafe(source, helperProjectDiscovery?.range) ? { runtimeSelectionUnsafe: true } : {}),
      ...(loadsWholePackage ? { loadsWholePackage } : {}),
      file: name,
      runner,
      includes,
      scripts: scripted?.scripts ?? scriptsInvoking(scripts, runner, name, isDefault),
      family: familyOfConfigName(scripted ? `jest.${posix.parse(name).name.replace(/[^a-z0-9-]/gi, "-")}.config.js` : name),
      excludeGlobs: extracted.excludeGlobs,
      ignoreRegexSources: extracted.ignoreRegexSources,
      roots: extracted.roots,
      declaresTests,
      isDefault,
      authoritative: understood && !vitePlugins,
    });
    const added = configs[configs.length - 1]!;
    if (understood && vitePlugins) readWithPlugins.add(added);
    if (unreadGlobs) unreadGlobReasons.set(added, unreadGlobs);
    if (named && pathsRead) pathProjectFiles.set(added, named.files);
    if (runner === "jest" && !discoveryError && !unreadGlobs && !declaresTests) {
      const suite = jestDefaultSuite(repoPath, name, source, extracted.ignoreRegexSources);
      if (suite) jestDefaults.set(added, { ...suite, complete: extracted.complete, conditional: extracted.complete || !extracted.rootsComplete ? undefined : conditionalJestIgnores(source, name) });
    }
  }

  // A root config file that is one of another config's projects runs as that project, not beside it, unless
  // a script runs it too.
  const projectFiles = new Set([...pathProjectFiles.values()].flat());
  for (let index = configs.length - 1; index >= 0; index -= 1) {
    const config = configs[index]!;
    if (projectFiles.has(config.file) && !config.scripts.length && !pathProjectFiles.has(config)) configs.splice(index, 1);
  }

  // A bare runner config still has a real default suite. Until those defaults can be
  // assigned per invocation, neither an explicit sibling nor a first matching config
  // can safely replace it. Partial declarations have the same missing-suite risk.
  if (configs.length > 1) {
    // A plain Jest config that names no tests runs Jest's documented default patterns, so beside other Jest
    // configs it claims those (#610). Beside Vitest the same patterns would claim Vitest's own files.
    const onlyJest = configs.every((config) => config.runner === "jest");
    for (const config of configs) {
      if (pathProjectFiles.has(config)) continue;
      const defaults = onlyJest ? jestDefaults.get(config) : undefined;
      if (defaults) {
        config.includes = defaults.includes;
        if (defaults.suites) config.suites = defaults.suites;
        if (defaults.files.length) config.inputs = [...(config.inputs ?? []), ...defaults.files];
        const errors = defaults.errors.filter(({ directory }) => !ownsTestScript(repoPath, directory));
        if (errors.length) config.projectDiscoveryErrors = errors;
        if (defaults.complete || !defaults.own.length) continue;
        // Ignore patterns that could not be read only matter for tests this config may run.
        config.discoveryError = "Multiple runner configurations require completely understood test includes; full validation required";
        config.discoveryErrorIncludes = defaults.own;
        if (defaults.conditional) config.discoveryErrorIgnores = defaults.conditional;
        continue;
      }
      if (!config.authoritative && !readWithPlugins.has(config) && !config.discoveryError && !config.projectDiscoveryErrors?.length) {
        config.discoveryError = "Multiple runner configurations require completely understood test includes; full validation required";
      }
    }
  }

  // One config whose globs could not be read names files the conventional defaults may not cover.
  for (const [config, reason] of unreadGlobReasons) config.discoveryError ??= reason;

  // THE REPLACEMENT RULE, and it is deliberately narrow.
  //
  // Only the DEFAULT config (`jest.config.ts`, `vitest.config.ts`) describes what the bare runner
  // executes, so only the default config may replace the runner built-in globs. A named variant
  // (`vitest.e2e.config.ts`) is a SEPARATE job: it ADDS its includes and says nothing about what
  // plain `vitest` runs. Treating a variant as authority over the default universe would drop every
  // `*.spec.ts` in a repository whose only config file happens to be an e2e one - narrowing on
  // evidence that does not bear on the question.
  //
  // And the default config must have been COMPLETELY understood. Wrong-wide costs compute;
  // wrong-narrow can hide a test the runner executes, which is the shape of a false green. Every
  // ambiguity resolves wide.
  const defaults = configs.filter((c) => c.isDefault);
  const replacedDefaults = defaults.length > 0 && defaults.every((c) => c.authoritative);

  const patterns = new Set<string>(replacedDefaults ? [] : DEFAULT_TEST_PATTERNS);
  for (const c of configs) for (const g of c.includes) patterns.add(g);

  // Excludes, ignores and roots are NARROWING, so they are honoured only from configs whose
  // declaration was fully understood - and only when the declaration is actually in force.
  // A restriction belongs to one runner invocation, not to the union of all suites.
  // With multiple configs, keep the conservative include union without global vetoes:
  // a named suite may deliberately run files excluded by the default config.
  const authoritative = replacedDefaults && configs.length === 1 ? defaults : [];
  return {
    configs,
    patterns: Array.from(patterns),
    replacedDefaults,
    excludeGlobs: Array.from(new Set(authoritative.flatMap((c) => c.excludeGlobs))),
    ignoreRegexSources: Array.from(new Set(authoritative.flatMap((c) => c.ignoreRegexSources))),
    roots: Array.from(new Set(authoritative.flatMap((c) => c.roots))),
  };
}

// --- glob matching (shared by analyzer / graph / impact so "is this a test?" has ONE answer) ---

function expandBraces(pattern: string): string[] {
  const match = /\{([^{}]*)\}/.exec(pattern);
  if (!match) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const out: string[] = [];
  for (const alt of match[1]!.split(",")) out.push(...expandBraces(`${prefix}${alt}${suffix}`));
  return out;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extended-glob groups - `?(a|b)`, `*(a|b)`, `+(a|b)`, `@(a|b)` - are not exotic: they appear in the
 * published default include globs of both vitest (`**\/*.{test,spec}.?(c|m)[jt]s?(x)`) and jest, and
 * in every config that copies them. Passed through to `RegExp` unchanged, `?(x)` reads as "an
 * optional preceding character, then a literal x", so `__tests__/base.js` matched nothing at all.
 * Measured cost before this fix (Phase 01 baseline, 2026-08-26): immerjs/immer discovered ZERO test
 * files from its own explicit `include: ["**\/__tests__\/**\/*.[jt]s?(x)"]`, while still classifying
 * 5 of 5 commits SELECTIVE at COMPLETE confidence.
 *
 * `!(...)` (negation) is deliberately not modelled - it needs real parsing to be correct. It is
 * widened to "any single path segment", which OVER-includes. Over-inclusion counts extra files as
 * tests; under-inclusion silently empties the test universe. The former is the safe direction.
 *
 * A bare `?` outside a group is a single-character wildcard (`[^/]`), which it also was not: it
 * previously reached the regex as a quantifier over whatever preceded it.
 */
/**
 * Wildcards inside an extglob body, translated by the same rules as the rest of the pattern.
 *
 * `?(*.)` in jest's `**\/?(*.)+(spec|test).[jt]s?(x)` means "optionally: anything, then a dot". The
 * body is a glob in its own right, so escaping it as a literal turns it into "optionally the two
 * characters `*` and `.`" - which no real path contains, so `src/foo.test.js` matched NOTHING while
 * the bare `test.js` still matched. Found 2026-08-30 while diagnosing Prettier, where it was one of
 * two defects in the same area (see the duplicate matcher deleted from impact.ts).
 *
 * Bracket expressions such as `[jt]` are left alone deliberately: they are already valid regex
 * character classes and mean the same thing in both syntaxes.
 */
function translateExtglobBody(body: string): string {
  return body.replace(/\\/g, "\\\\").replace(/\./g, "\\.").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
}

/** Marks each `[` that no later `]` closes, so globToRegex restores it as a literal `\[`. */
function literalUnclosedBrackets(pattern: string): string {
  let out = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]!;
    if (character !== "[") { out += character; continue; }
    const close = pattern.indexOf("]", index + 1);
    if (close < 0) { out += "\0LB\0"; continue; }
    out += pattern.slice(index, close + 1);
    index = close;
  }
  return out;
}

function globToRegex(pattern: string): RegExp {
  // Runner globs are relative to their configured root; a leading ./ is not a directory.
  pattern = pattern.replace(/^(?:\.\/)+/, "");
  // Extglob bodies contain `*`, `?` and `|` that must not be rewritten by the wildcard rules below,
  // so they are lifted out behind placeholders first and restored last.
  const groups: string[] = [];
  let working = pattern.replace(/([?*+@!])\(([^()]*)\)/g, (_match, operator: string, body: string) => {
    const alternatives = body.split("|").map(translateExtglobBody).join("|");
    const source =
      operator === "!"
        ? "[^/]*"
        : `(?:${alternatives})${operator === "?" ? "?" : operator === "*" ? "*" : operator === "+" ? "+" : ""}`;
    groups.push(source);
    return `\0X${groups.length - 1}\0`;
  });

  // A `[` with no closing `]` is a literal character, as in picomatch. Passed through, it made `new RegExp`
  // throw and failed the whole analysis: a Python f-string `.../{create_response.json['id']}` read as a glob
  // (DiffCI/core#459).
  working = literalUnclosedBrackets(working);

  // `[!...]` negates a class as `[^...]` does, and neither matches `/` (picomatch). Read as a regex, `[!d]`
  // meant "! or d", so DentalPresence's `scripts/[!d]*.test.ts` took in the very d1-* files it excludes
  // (DiffCI/core#355).
  working = working.replace(/\[[!^]/g, "[^/");

  // `+`, `$` and `^` (outside a `[^...]` class) are literal in globs, as in picomatch: Remix route files
  // (`users.$id.tsx`) and remix-flat-routes folders (`_auth+/`) use them. A bare `**` matches every path.
  working = working.replace(/\\/g, "\\\\").replace(/\./g, "\\.").replace(/[+$]|(?<!\[)\^/g, "\\$&");
  if (working === "**") return /^.*$/;
  working = working
    .replace(/\*\*\//g, "\0GS\0")
    .replace(/\/\*\*/g, "\0SG\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\0GS\0/g, "(?:.*/)?")
    .replace(/\0SG\0/g, "(?:/.*)?");
  working = working.replace(/\0X(\d+)\0/g, (_match, index: string) => groups[Number(index)]!).replace(/\0LB\0/g, "\\[");
  try {
    return new RegExp(`^${working}$`);
  } catch {
    // Anything else the regex engine rejects (an unbalanced `(`) is matched as literal text with `*` and `?`
    // wildcards, so one odd word in a file can never fail the analysis (DiffCI/core#459).
    const literal = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0A").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\0A/g, ".*");
    return new RegExp(`^${literal}$`);
  }
}

/** Matches a repo-relative posix path against one glob, with brace and extglob support. Exported so
 * analyzer discovery, graph node flags and impact classification all share ONE definition of a
 * match rather than the two near-identical copies that existed before Phase 01. */
export function matchesGlob(path: string, pattern: string): boolean {
  let compiled = compiledGlobs.get(pattern);
  if (!compiled) {
    compiled = expandBraces(pattern).map(globToRegex);
    // One analysis asks about few patterns; a long-lived process must not keep every one it ever saw.
    if (compiledGlobs.size >= 2000) compiledGlobs.clear();
    compiledGlobs.set(pattern, compiled);
  }
  return compiled.some((regex) => regex.test(path));
}

/** A glob is asked about for every file of a repository, and compiling it costs far more than matching. */
const compiledGlobs = new Map<string, RegExp[]>();

export interface TestFileMatcher {
  (repoRelativePath: string): boolean;
  readonly patterns: readonly string[];
}

export interface TestFileMatcherOptions {
  /** Globs that disqualify a file, from the declared frameworks' own default excludes. */
  excludePatterns?: readonly string[];
  /** Globs whose match wins over any exclude - DiffCI's conventional patterns and anything the
   * repository declared explicitly in its own config. A repository that names a file a test has
   * settled the question; only files pulled in by a framework's DEFAULT includes are subject to
   * that framework's default excludes (Phase 01, 2026-08-26). */
  authoritativePatterns?: readonly string[];
  /** Jest `testPathIgnorePatterns`, compiled. A match disqualifies the file outright - the runner
   * would not execute it, so DiffCI must not model it as executable (defect 17). */
  ignoreRegexes?: readonly RegExp[];
  /** Jest `roots`. A file outside every root is outside the runner universe. Empty = no limit. */
  roots?: readonly string[];
}

function compile(patterns: readonly string[], widenBarePatterns = true): RegExp[] {
  return patterns.flatMap((p) => expandBraces(!widenBarePatterns || p.includes("/") ? p : `**/${p}`)).map(globToRegex);
}

/** Builds a matcher over repo-relative posix paths. Patterns without a slash (bare filename globs)
 * are treated as `**\/<pattern>` so a config's `*.spec.ts` still means "anywhere". */
export function createTestFileMatcher(
  patterns: readonly string[],
  options: TestFileMatcherOptions = {},
): TestFileMatcher {
  const regexes = compile(patterns);
  // Widening an include is conservative, but widening an exclude can hide tests.
  // In particular, `example.test.js` excludes only that root-relative file.
  const excludes = compile(options.excludePatterns ?? [], false);
  const authoritative = compile(options.authoritativePatterns ?? []);
  const ignoreRegexes = options.ignoreRegexes ?? [];
  const roots = options.roots ?? [];
  const fn = ((path: string) => {
    // Runner-universe vetoes come FIRST, ahead of even the authoritative patterns. A file the
    // configured runner will not execute is not a test DiffCI can select, however strongly
    // DiffCI conventions or the repository own include globs say it looks like one.
    if (!isUnderRoots(path, roots)) return false;
    if (isIgnoredPath(path, ignoreRegexes)) return false;
    if (authoritative.some((r) => r.test(path))) return true;
    if (excludes.some((r) => r.test(path))) return false;
    return regexes.some((r) => r.test(path));
  }) as TestFileMatcher;
  Object.defineProperty(fn, "patterns", { value: Object.freeze([...patterns]) });
  return fn;
}

/** The one place that turns a profile into a matcher, so analyzer discovery, graph node flags and
 * impact classification cannot disagree about what a test is. */
export function testFileMatcherForProfile(profile: {
  goTestPackages?: Record<string, string>;
  rustTestPackages?: Record<string, string>;
  gradleTestProjects?: Record<string, string>;
  instrumentedTests?: readonly string[];
  testPatterns?: readonly string[];
  testExcludePatterns?: readonly string[];
  testAuthoritativePatterns?: readonly string[];
  testIgnoreRegexSources?: readonly string[];
  testRoots?: readonly string[];
}): TestFileMatcher {
  // Adapter-reported tests are tests whatever their names: Gradle runs every class in a test source set.
  const adapterTests = new Set([...Object.keys(profile.goTestPackages ?? {}), ...Object.keys(profile.rustTestPackages ?? {}), ...Object.keys(profile.gradleTestProjects ?? {}), ...(profile.instrumentedTests ?? [])]);
  if (adapterTests.size) {
    const jsMatcher = testFileMatcherForProfile({ ...profile, goTestPackages: undefined, rustTestPackages: undefined, gradleTestProjects: undefined, instrumentedTests: undefined });
    const matcher = ((path: string) => adapterTests.has(path) || jsMatcher(path)) as TestFileMatcher;
    Object.defineProperty(matcher, "patterns", { value: jsMatcher.patterns });
    return matcher;
  }
  if (!profile.testPatterns) return DEFAULT_TEST_FILE_MATCHER;
  return createTestFileMatcher(profile.testPatterns, {
    excludePatterns: profile.testExcludePatterns,
    authoritativePatterns: profile.testAuthoritativePatterns,
    ignoreRegexes: compileIgnoreRegexes(profile.testIgnoreRegexSources ?? []),
    roots: profile.testRoots,
  });
}

/** The pre-2026-08-23 behaviour, kept as the fallback when no profile is available. */
export const DEFAULT_TEST_FILE_MATCHER: TestFileMatcher = createTestFileMatcher(DEFAULT_TEST_PATTERNS);
