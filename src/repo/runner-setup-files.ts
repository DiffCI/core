// SPDX-License-Identifier: MIT
/**
 * Files a Jest or Vitest configuration runs around every test (2026-11-16, issue #139).
 *
 * `setupFiles`, `setupFilesAfterEnv`, `globalSetup` and their siblings are named only by the runner
 * configuration, never imported, so the dependency graph saw a changed setup file as source with no
 * dependents and selected no tests. A broken setup file fails the whole suite, so a change to one runs
 * every test.
 *
 * Each configuration's setup values are read statically: every string literal inside the value counts,
 * resolved against the configuration's directory (Jest's `<rootDir>` included), with or without an
 * extension. A setup key whose value holds no string literal at all (`setupFiles: files`) cannot be
 * read, and then any changed source file might be a setup file, so the caller falls back to the full suite.
 */
import { angularTestSetup, karmaConfigFiles } from "./angular-setup.js";
import { parseImportRefs } from "./import-refs.js";
import { scriptConfigs } from "./script-configs.js";
import { isStylesheetPath, readStyleImports, resolveStyleImport } from "./style-imports.js";
import { matchesGlob } from "./test-discovery.js";
import { posix } from "node:path";
import ts from "typescript";

/** Configuration keys whose values are files the runner loads around every test. */
const SETUP_KEYS = new Set([
  "setupFiles", "setupFilesAfterEnv", "globalSetup", "globalTeardown", "testEnvironment",
  "snapshotSerializers", "snapshotResolver", "testSequencer", "testResultsProcessor", "reporters",
]);

const RUNNER_CONFIG = /^(?:jest\.config|vitest\.config|vite\.config|vitest\.workspace|vitest\.projects)\.(?:[cm]?[jt]s|json)$/;
const CODE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/;

export interface SetupOwner {
  readonly config: string;
  /** Project/package directory when setup is scoped to it; `undefined` means repository-wide (or defer to `scopedConfigDirectory`). */
  readonly scope?: string;
  /** True when `scope` was decided here (e.g. from `angular.json`), so `undefined` means FULL without re-checking `scopedConfigDirectory`. */
  readonly scopeFixed?: boolean;
}

export interface RunnerSetupFiles {
  /** Repo-relative setup file -> the configuration that names it. */
  readonly named: ReadonlyMap<string, string>;
  /** Repo-relative setup file -> every configuration/project owner that reaches it. */
  readonly owners: ReadonlyMap<string, readonly SetupOwner[]>;
  /** Configurations with a setup key DiffCI could not read. */
  readonly unreadable: readonly string[];
  /** Specific setup configuration errors (e.g. unreadable `angular.json` or unresolvable Angular paths). */
  readonly errors: readonly string[];
  /** The files in `named` a configuration names or a setup file reaches through a runtime import. The rest
   * are reached only through `import type`/`export type`, which a type-stripping runner erases. */
  readonly runtime: ReadonlySet<string>;
  /** Runtime-reachable owners per file. */
  readonly runtimeOwners: ReadonlyMap<string, readonly SetupOwner[]>;
}

const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;
const TYPE_ONLY_IMPORT = /(?:^|[;}\n])\s*(?:import|export)\s+type\b[^;'"]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g;

// `import { type A, type B } from "./x"`: every specifier is a type, so a type-stripping runner drops the whole
// statement just as it does `import type` (2026-12-09 Sanity replay s84, #438). One value specifier, a default
// import or empty braces (a side-effect import) keeps the statement at runtime.
const BRACED_IMPORT = /(?:^|[;}\n])\s*(?:import|export)\s*\{([^{}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/g;

/** Whether the contents of `{ ... }` are specifiers that are all `type X`, with at least one. */
function allInlineTypes(braced: string): boolean {
  const specifiers = braced.split(",").map((part) => part.trim()).filter((part) => part !== "");
  return specifiers.length > 0 && specifiers.every((part) => /^type\s/.test(part));
}

/** Relative modules `content` loads through a mock call: an automock, a spy, a factory that may take the original,
 * `importActual`. A mock whose factory replaces the module loads nothing (see `mockReplaced`). */
function mockLoads(path: string, content: string): string[] {
  if (!/mock|Actual|\\u/i.test(content)) return [];
  return parseImportRefs(path, content, { languageVersion: ts.ScriptTarget.Latest }).refs
    .filter((ref) => ref.mock && !ref.mockReplaced && /^\.{1,2}\//.test(ref.specifier))
    .map((ref) => ref.specifier);
}

/** Relative specifiers in the file at `path`, each with whether any statement importing it survives type stripping. */
function relativeImports(path: string, content: string): Map<string, boolean> {
  const count = (pattern: RegExp) => {
    const counts = new Map<string, number>();
    for (const match of content.matchAll(pattern)) counts.set(match[1]!, (counts.get(match[1]!) ?? 0) + 1);
    return counts;
  };
  const typeOnly = count(TYPE_ONLY_IMPORT);
  for (const match of content.matchAll(BRACED_IMPORT)) {
    if (allInlineTypes(match[1]!)) typeOnly.set(match[2]!, (typeOnly.get(match[2]!) ?? 0) + 1);
  }
  const imports = new Map([...count(RELATIVE_IMPORT)].map(([specifier, total]) => [specifier, total > (typeOnly.get(specifier) ?? 0)]));
  for (const specifier of mockLoads(path, content)) imports.set(specifier, true);
  return imports;
}

/** Options and commands that make a script run a configuration on tests outside the package's directory. */
const MOVES_TEST_ROOT = /(?:^|\s)(?:--(?:root|dir|rootDir|roots|projects?|workspace|prefix)|-r|-C)(?=[\s=]|$)|(?:^|[\s&|;(])(?:cd|pushd)\s/;

function scopedOwner(config: string, scope: string | undefined): SetupOwner {
  return scope === undefined ? { config } : { config, scope, scopeFixed: true };
}

function isRunnerConfig(path: string): boolean {
  return !path.split("/").includes("node_modules") && RUNNER_CONFIG.test(posix.basename(path));
}

/** String literals inside one setup value, or `undefined` when there are none to read. */
function literalsIn(node: ts.Node): string[] | undefined {
  const values: string[] = [];
  const visit = (child: ts.Node): void => {
    if (ts.isStringLiteral(child) || ts.isNoSubstitutionTemplateLiteral(child)) values.push(child.text);
    // `path.join(__dirname, "test", "setup.ts")` and `resolve(...)`: the literal arguments joined are the path.
    if (ts.isCallExpression(child)) {
      const parts = child.arguments.filter((a) => ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)).map((a) => (a as ts.StringLiteral).text);
      if (parts.length > 1) values.push(parts.join("/"));
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return values.length > 0 ? values : undefined;
}

/** Setup values of a JS/TS configuration; `undefined` marks one it could not read. */
function codeConfigValues(path: string, content: string): Array<string[] | undefined> {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const found: Array<string[] | undefined> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && SETUP_KEYS.has(node.name.text)) {
      found.push(literalsIn(node.initializer));
    } else if (ts.isShorthandPropertyAssignment(node) && SETUP_KEYS.has(node.name.text)) {
      found.push(undefined);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Setup values of a JSON configuration or `package.json#jest`. */
function jsonConfigValues(value: unknown): string[][] {
  const found: string[][] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== "object") return;
    for (const [key, child] of Object.entries(node)) {
      if (SETUP_KEYS.has(key)) {
        const strings: string[] = [];
        const collect = (item: unknown): void => {
          if (typeof item === "string") strings.push(item);
          else if (Array.isArray(item)) item.forEach(collect);
          else if (item && typeof item === "object") Object.values(item).forEach(collect);
        };
        collect(child);
        found.push(strings);
      } else visit(child);
    }
  };
  visit(value);
  return found;
}

/** Repo-relative candidates a literal may name, relative to each base directory (the configuration's own,
 * and Jest's literal `rootDir` when it sets one). */
function candidatePaths(bases: readonly string[], literal: string): string[] {
  const cleaned = literal.replace(/^<rootDir>\/?/, "").trim();
  if (!cleaned || cleaned.startsWith("/") || /^[a-z]+:/i.test(cleaned)) return [];
  return bases.flatMap((base) => {
    const joined = posix.normalize(posix.join(base || ".", cleaned));
    return joined.startsWith("../") || joined === ".." ? [] : [joined.replace(/^\.\//, "")];
  });
}

/**
 * Jest's literal `rootDir` values and the literal entries of its `projects` (#480).
 *
 * Jest resolves `<rootDir>` and relative setup paths against `rootDir`, which a configuration may move away
 * from its own directory: gx-compliance's `jest.config.js` sets `rootDir: 'src'` and names its real suites
 * as `projects: ['<rootDir>/../jest-unit.config.js', ...]`. Those project files set `rootDir: 'src'` too and
 * name `<rootDir>/tests/setTestEnvVars.js`, which lives at `src/tests/`. Resolving only against the
 * configuration's directory would miss it, and the project files themselves match no runner-config name.
 * Every literal `rootDir` counts as a base beside the configuration's directory: an extra candidate only
 * names more setup files. A computed `rootDir` already keeps the full run through test discovery.
 */
function jestLayout(path: string, content: string, configDir: string): { bases: string[]; projects: string[] } {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const rootDirs: string[] = [];
  const projects: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      const value = node.initializer;
      if (node.name.text === "rootDir" && (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value))) rootDirs.push(value.text);
      if (node.name.text === "projects" && ts.isArrayLiteralExpression(value)) {
        for (const element of value.elements) if (ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element)) projects.push(element.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const bases = [configDir, ...rootDirs.flatMap((rootDir) => candidatePaths([configDir], rootDir === "." || rootDir === "./" ? "" : rootDir))];
  const projectFiles = projects.flatMap((project) => project.startsWith("<rootDir>")
    ? candidatePaths(bases, project)
    : candidatePaths([configDir], project));
  return { bases: [...new Set(bases)], projects: [...new Set(projectFiles)] };
}

/**
 * Setup files named by every runner configuration in `files` (repository paths at HEAD). `read` returns
 * a file's text, or `undefined` when it cannot be read.
 */
export function runnerSetupFiles(files: readonly string[], read: (path: string) => string | undefined): RunnerSetupFiles {
  const fileSet = new Set(files);
  const named = new Map<string, string>();
  const owners = new Map<string, SetupOwner[]>();
  const ownerKeys = new Map<string, Set<string>>();
  const runtime = new Set<string>();
  const runtimeOwners = new Map<string, SetupOwner[]>();
  const runtimeOwnerKeys = new Map<string, Set<string>>();
  const ownerStyleIncludePaths = new Map<string, Set<string>>();
  const unreadable: string[] = [];
  const errors: string[] = [];
  const byStem = new Map<string, string[]>();
  for (const file of files) {
    if (!CODE_EXTENSION.test(file)) continue;
    const stem = file.replace(CODE_EXTENSION, "");
    byStem.set(stem, [...(byStem.get(stem) ?? []), file]);
    if (posix.basename(stem) === "index") {
      const dir = posix.dirname(stem);
      byStem.set(dir, [...(byStem.get(dir) ?? []), file]);
    }
  }
  const ownerKey = (owner: SetupOwner) => `${owner.config}\0${owner.scope ?? ""}\0${owner.scopeFixed ? "1" : "0"}`;
  const addOwner = (file: string, owner: SetupOwner, atRuntime: boolean): boolean => {
    let changed = false;
    const key = ownerKey(owner);
    let keys = ownerKeys.get(file);
    if (!keys) { keys = new Set(); ownerKeys.set(file, keys); }
    if (!keys.has(key)) {
      keys.add(key);
      const list = owners.get(file);
      if (list) list.push(owner); else owners.set(file, [owner]);
      if (!named.has(file)) named.set(file, owner.config);
      changed = true;
    }
    if (atRuntime) {
      runtime.add(file);
      let rKeys = runtimeOwnerKeys.get(file);
      if (!rKeys) { rKeys = new Set(); runtimeOwnerKeys.set(file, rKeys); }
      if (!rKeys.has(key)) {
        rKeys.add(key);
        const list = runtimeOwners.get(file);
        if (list) list.push(owner); else runtimeOwners.set(file, [owner]);
        changed = true;
      }
    }
    return changed;
  };
  const record = (owner: SetupOwner, literals: string[], bases?: readonly string[]) => {
    const configDir = posix.dirname(owner.config) === "." ? "" : posix.dirname(owner.config);
    for (const literal of literals) {
      for (const candidate of candidatePaths(bases ?? [configDir], literal)) {
        const matches = fileSet.has(candidate) ? [candidate] : byStem.get(candidate) ?? [];
        for (const match of matches) addOwner(match, owner, true);
      }
    }
  };
  // Jest project configurations a runner configuration names join the scan (#480).
  const configs = files.filter((file) => (posix.basename(file) === "package.json" && !file.split("/").includes("node_modules")) || isRunnerConfig(file));
  const projectConfigs = new Set<string>();
  const vitestBases = new Map<string, string[]>();
  // The package whose tests alone a script-named configuration runs, or `undefined` when that is not certain (#612).
  const scriptScopes = new Map<string, string | undefined>();
  const scanned = new Set<string>();
  for (let index = 0; index < configs.length; index++) {
    const file = configs[index]!;
    if (scanned.has(file)) continue;
    scanned.add(file);
    const isManifest = posix.basename(file) === "package.json" && !file.split("/").includes("node_modules");
    const content = read(file);
    if (content === undefined) continue;
    if (isManifest || file.endsWith(".json")) {
      let parsed: unknown;
      try { parsed = JSON.parse(content); } catch { continue; }
      const scope = isManifest ? (parsed as { jest?: unknown } | null)?.jest : parsed;
      const directory = posix.dirname(file) === "." ? "" : posix.dirname(file);
      const { bases } = jestLayout(file, `(${JSON.stringify(scope ?? {})})`, directory);
      for (const literals of jsonConfigValues(scope)) record({ config: isManifest ? `${file}#jest` : file }, literals, bases);
      // A config only a script names (`jest --config test/jest-e2e.json`) has setup files too.
      const scripts = (isManifest ? (parsed as { scripts?: Record<string, unknown> } | null)?.scripts : undefined) ?? {};
      for (const runner of ["jest", "vitest"] as const) {
        for (const [path, names] of scriptConfigs(scripts, runner)) {
          const config = posix.join(directory, path);
          if (!fileSet.has(config)) continue;
          const ownScope = !isRunnerConfig(config) && names.every((name) => !MOVES_TEST_ROOT.test(String(scripts[name])))
            ? scriptConfigDirectory(config, directory, files, read) : undefined;
          scriptScopes.set(config, scriptScopes.has(config) && scriptScopes.get(config) !== ownScope ? undefined : ownScope);
          // Its name does not show it is configuration, so a change to it, or to a config it extends, counts
          // like one to a setup file, even when the change is what stops it from naming any test.
          if (!isRunnerConfig(config)) addOwner(config, scopedOwner(`${file}#scripts`, ownScope), true);
          if (scanned.has(config)) continue;
          // Vitest resolves setup files against the directory it runs in, Jest against the config's rootDir.
          if (runner === "jest") projectConfigs.add(config);
          else vitestBases.set(config, [directory, posix.dirname(config) === "." ? "" : posix.dirname(config)]);
          configs.push(config);
        }
      }
      continue;
    }
    const configDir = posix.dirname(file) === "." ? "" : posix.dirname(file);
    const jest = /^jest/.test(posix.basename(file)) || projectConfigs.has(file) ? jestLayout(file, content, configDir) : undefined;
    for (const project of jest?.projects ?? []) {
      if (fileSet.has(project) && CODE_EXTENSION.test(project) && !scanned.has(project)) { projectConfigs.add(project); configs.push(project); }
    }
    for (const literals of codeConfigValues(file, content)) {
      if (literals === undefined) { if (!unreadable.includes(file)) unreadable.push(file); continue; }
      record(scopedOwner(file, scriptScopes.get(file)), literals, jest?.bases ?? vitestBases.get(file));
    }
  }
  const scopedConfigs = [...scriptScopes].filter(([, scope]) => scope !== undefined).map(([config]) => config);
  if (scopedConfigs.length > 0) {
    // Another package's script may run the same file (`vitest --config ../a/vitest.node.ts`), on its own tests.
    const scoped = new Set(scopedConfigs);
    for (const file of files) {
      if (posix.basename(file) !== "package.json" || file.split("/").includes("node_modules")) continue;
      const content = read(file);
      if (content === undefined || !content.includes("../")) continue;
      let scripts: Record<string, unknown>;
      try { scripts = (JSON.parse(content) as { scripts?: Record<string, unknown> } | null)?.scripts ?? {}; } catch { continue; }
      for (const script of Object.values(scripts)) {
        for (const [token] of String(script).matchAll(/\.\.\/[^\s"'&|;]+/g)) {
          const target = posix.normalize(posix.join(posix.dirname(file), token));
          if (scoped.has(target)) addOwner(target, { config: `${file}#scripts` }, true);
        }
      }
    }
  }

  // Angular CLI projects declare test setup files and runner/Karma configs in `angular.json` (#592).
  const angular = angularTestSetup(files, read);
  for (const path of angular.unreadable) if (!unreadable.includes(path)) unreadable.push(path);
  for (const error of angular.errors) if (!errors.includes(error)) errors.push(error);
  for (const entry of angular.entries) {
    const owner: SetupOwner = { config: entry.config, scope: entry.scope, scopeFixed: true };
    addOwner(entry.path, owner, true);
    if (entry.styleIncludePaths.length > 0) {
      const key = ownerKey(owner);
      let set = ownerStyleIncludePaths.get(key);
      if (!set) { set = new Set(); ownerStyleIncludePaths.set(key, set); }
      for (const dir of entry.styleIncludePaths) set.add(dir);
    }
  }
  const nonNodeModuleFiles = files.filter((file) => !file.split("/").includes("node_modules"));
  for (const ref of angular.configRefs) {
    const content = read(ref.path);
    if (content === undefined) {
      if (!unreadable.includes(ref.path)) unreadable.push(ref.path);
      const detail = `${ref.path} referenced by ${ref.from} could not be read`;
      if (!errors.includes(detail)) errors.push(detail);
      continue;
    }
    const configDir = posix.dirname(ref.path) === "." ? "" : posix.dirname(ref.path);
    const effectiveScope = ref.scope !== undefined && ref.kind === "runner"
      && (ref.path.endsWith(".json") || configWidensScope(ref.path, files, read))
      ? undefined
      : ref.scope;
    const configOwner: SetupOwner = { config: ref.from, scope: effectiveScope, scopeFixed: true };
    const nestedOwner: SetupOwner = { config: ref.path, scope: effectiveScope, scopeFixed: true };
    addOwner(ref.path, configOwner, true);
    if (ref.kind === "karma") {
      const karma = karmaConfigFiles(ref.path, content);
      const failKarma = (detail: string) => {
        if (!unreadable.includes(ref.path)) unreadable.push(ref.path);
        if (!errors.includes(detail)) errors.push(detail);
      };
      if (karma.unreadable) {
        failKarma(`${ref.path} referenced by ${ref.from} has unreadable Karma file settings`);
      }
      const karmaBases = [configDir, ...ref.bases];
      if (karma.basePath !== undefined) {
        if (karma.basePath.startsWith("/") || karma.basePath.includes("\\") || /^[A-Za-z]:/.test(karma.basePath)) {
          failKarma(`${ref.path} referenced by ${ref.from} has unresolvable Karma basePath "${karma.basePath}"`);
        } else {
          const joined = posix.normalize(posix.join(configDir || ".", karma.basePath)).replace(/(?<!\/)\/+$/, "");
          if (joined === ".." || joined.startsWith("../")) {
            failKarma(`${ref.path} referenced by ${ref.from} has unresolvable Karma basePath "${karma.basePath}"`);
          } else {
            karmaBases.unshift(joined === "." ? "" : joined.replace(/^\.\//, ""));
          }
        }
      }
      const uniqueKarmaBases = [...new Set(karmaBases)];
      for (const literal of karma.literals) {
        const raw = literal.trim();
        if (!raw) {
          failKarma(`${ref.path} referenced by ${ref.from} has an empty Karma files entry`);
          continue;
        }
        if (/^(?:https?:)?\/\//i.test(raw) || raw.replace(/^\.\//, "").startsWith("node_modules/")) continue;
        if (raw.startsWith("!") || raw.startsWith("/") || raw.includes("\\") || /^[A-Za-z]:/.test(raw)) {
          failKarma(`${ref.path} referenced by ${ref.from} has unresolvable Karma files entry "${raw}"`);
          continue;
        }
        if (/[*?{}[\]]/.test(raw)) {
          let matched = false;
          for (const base of uniqueKarmaBases) {
            const joined = posix.normalize(posix.join(base || ".", raw));
            if (joined === ".." || joined.startsWith("../")) continue;
            const pattern = joined.replace(/^\.\//, "");
            const hits = nonNodeModuleFiles.filter((file) => matchesGlob(file, pattern));
            if (hits.length > 0) {
              for (const hit of hits) addOwner(hit, nestedOwner, true);
              matched = true;
              break;
            }
          }
          if (!matched) {
            failKarma(`${ref.path} referenced by ${ref.from} has Karma files pattern "${raw}" matching no repository files`);
          }
          continue;
        }
        let matched = false;
        for (const base of uniqueKarmaBases) {
          for (const candidate of candidatePaths([base], raw)) {
            const hits = fileSet.has(candidate) ? [candidate] : byStem.get(candidate) ?? [];
            if (hits.length > 0) {
              for (const hit of hits) addOwner(hit, nestedOwner, true);
              matched = true;
            }
          }
          if (matched) break;
        }
        if (!matched) {
          failKarma(`${ref.path} referenced by ${ref.from} has Karma files entry "${raw}" that could not be resolved`);
        }
      }
    } else if (ref.path.endsWith(".json")) {
      let parsed: unknown;
      try { parsed = JSON.parse(content); } catch {
        if (!unreadable.includes(ref.path)) unreadable.push(ref.path);
        const detail = `${ref.path} referenced by ${ref.from} could not be parsed`;
        if (!errors.includes(detail)) errors.push(detail);
        continue;
      }
      for (const literals of jsonConfigValues(parsed)) record(nestedOwner, literals, [...new Set([...ref.bases, configDir])]);
    } else {
      for (const literals of codeConfigValues(ref.path, content)) {
        if (literals === undefined) { if (!unreadable.includes(ref.path)) unreadable.push(ref.path); continue; }
        record(nestedOwner, literals, [...new Set([...ref.bases, configDir])]);
      }
    }
  }

  // Setup files often sit outside the dependency graph's source roots (`test/setup.ts`), so the modules
  // and stylesheets they import are followed here too: relative specifiers only, resolved like the graph resolves them.
  const queue = [...owners.keys()];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const content = read(next);
    if (content === undefined) continue;
    const nextOwners = [...(owners.get(next) ?? [])];
    const nextRuntimeOwners = [...(runtimeOwners.get(next) ?? [])];
    const propagateOwners = (target: string, ownerList: readonly SetupOwner[], runtimeOwnerList: readonly SetupOwner[], atRuntime: boolean) => {
      let changed = false;
      for (const owner of ownerList) {
        if (addOwner(target, owner, false)) changed = true;
      }
      if (atRuntime) {
        for (const owner of runtimeOwnerList) {
          if (addOwner(target, owner, true)) changed = true;
        }
      }
      if (changed) queue.push(target);
    };
    const propagate = (target: string, atRuntime: boolean) => propagateOwners(target, nextOwners, nextRuntimeOwners, atRuntime);
    if (isStylesheetPath(next)) {
      const styleImports = readStyleImports(content, next);
      if (styleImports.dynamic) {
        if (!unreadable.includes(next)) unreadable.push(next);
        const detail = `stylesheet ${next} has a dynamic style import`;
        if (!errors.includes(detail)) errors.push(detail);
      }
      const nextRuntimeKeys = new Set(nextRuntimeOwners.map(ownerKey));
      for (const specifier of styleImports.specifiers) {
        const relativeTarget = resolveStyleImport(next, specifier, (candidate) => fileSet.has(candidate));
        if (relativeTarget !== undefined) {
          propagate(relativeTarget, true);
          continue;
        }
        // Resolve against each owner's own `stylePreprocessorOptions.includePaths` without stopping at the
        // first match across projects or configurations.
        for (const owner of nextOwners) {
          const key = ownerKey(owner);
          const includePaths = ownerStyleIncludePaths.get(key);
          if (!includePaths) continue;
          const isRuntime = nextRuntimeKeys.has(key);
          for (const dir of includePaths) {
            const syntheticImporter = dir ? `${dir}/_index.scss` : "_index.scss";
            const target = resolveStyleImport(syntheticImporter, specifier, (candidate) => fileSet.has(candidate));
            if (target !== undefined) {
              propagateOwners(target, [owner], isRuntime ? [owner] : [], isRuntime);
            }
          }
        }
      }
      continue;
    }
    for (const [specifier, atRuntime] of relativeImports(next, content)) {
      const target = posix.normalize(posix.join(posix.dirname(next), specifier));
      const stem = target.replace(/\.[cm]?js$/, "");
      const resolved = fileSet.has(target) ? [target] : byStem.get(stem) ?? [];
      for (const file of resolved) propagate(file, atRuntime);
    }
  }
  if (scopedConfigs.length > 0) {
    // A standard configuration loads its relative imports too, but is no owner of them above. While a
    // script-named configuration counted for the whole repository that could not matter; now that one may be
    // confined to its package, a file both load also counts for the standard configuration.
    for (const config of files.filter((file) => isRunnerConfig(file) && !file.endsWith(".json"))) {
      const seen = new Set([config]);
      const pending = [config];
      for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
        for (const specifier of relativeImports(next, read(next) ?? "").keys()) {
          const target = posix.normalize(posix.join(posix.dirname(next), specifier));
          for (const file of fileSet.has(target) ? [target] : byStem.get(target.replace(/\.[cm]?js$/, "")) ?? []) {
            if (seen.has(file)) continue;
            seen.add(file);
            pending.push(file);
            if (owners.has(file)) addOwner(file, { config }, runtime.has(file));
          }
        }
      }
    }
  }
  return { named, owners, unreadable: unreadable.sort(), errors, runtime, runtimeOwners };
}

/** Keys that can send a configuration's tests outside its own directory, or fan one file out to several suites. */
const SCOPE_WIDENING_KEYS = new Set(["include", "includeSource", "dir", "root", "rootDir", "roots", "projects", "workspace", "testMatch", "testRegex"]);
/** Bare imports a configuration may use without hiding where its tests live. */
const NEUTRAL_BARE_IMPORT = /^(?:vitest(?:\/.*)?|vite|jest|@jest\/.*|@vitejs\/.*|@vitest\/.*|@pandacss\/vite|(?:@[\w-]+\/)?(?:vite-plugin-|unplugin-)[\w.-]+|node:.*|path|url|os|fs)$/;

/** The file a workspace package's `exports` (or `main`) maps `subpath` to, as a repository path; `undefined` when unknown. */
function workspaceEntry(manifestPath: string, manifest: { main?: unknown; exports?: unknown }, subpath: string, fileSet: ReadonlySet<string>): string | undefined {
  const target = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(target).find((candidate) => candidate !== undefined);
    if (value !== null && typeof value === "object") {
      for (const condition of ["import", "default", "node", "require"]) {
        const found = target((value as Record<string, unknown>)[condition]);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  let mapped: string | undefined;
  const exported = manifest.exports;
  if (exported !== null && typeof exported === "object" && !Array.isArray(exported) && Object.keys(exported).some((key) => key.startsWith("."))) {
    mapped = target((exported as Record<string, unknown>)[subpath]);
  } else if (subpath === ".") {
    mapped = target(exported) ?? (typeof manifest.main === "string" ? manifest.main : undefined);
  }
  if (mapped === undefined || !mapped.startsWith(".") || mapped.includes("*")) return undefined;
  const resolved = posix.normalize(posix.join(posix.dirname(manifestPath), mapped));
  return fileSet.has(resolved) ? resolved : undefined;
}

/** Whether `node` is an array of literal patterns that all stay inside the directory the runner starts in. */
function literalPatternsInside(node: ts.Node): boolean {
  return ts.isArrayLiteralExpression(node) && node.elements.every((element) => (ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element))
    && !element.text.includes("..") && !/^(?:[!/\\]|[A-Za-z]:)/.test(element.text));
}

/**
 * Whether a configuration names one of the widening keys outside `coverage`, which selects no test. With
 * `fromPackage` the runner is known to start in the package's directory, so a literal `include` inside it is fine.
 */
function widensScope(path: string, content: string, fromPackage = false): boolean {
  const source = ts.createSourceFile(path, fromPackage && path.endsWith(".json") ? `(${content})` : content, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const keyOf = (node: ts.PropertyName | ts.Node): string | undefined => ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : undefined;
  const visit = (node: ts.Node): boolean => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) ) {
      const key = keyOf(node.name);
      if (key === "coverage") return false;
      if (fromPackage && (key === "include" || key === "includeSource") && ts.isPropertyAssignment(node) && literalPatternsInside(node.initializer)) return false;
      if (key !== undefined && SCOPE_WIDENING_KEYS.has(key)) return true;
    }
    // `config.test.root = "../.."`.
    if (fromPackage && ts.isBinaryExpression(node) && ts.isPropertyAccessExpression(node.left) && SCOPE_WIDENING_KEYS.has(node.left.name.text)) return true;
    return ts.forEachChild(node, (child) => visit(child) || undefined) === true;
  };
  return visit(source);
}
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

/** Whether a code runner configuration (or any module it imports) widens test scope or cannot be read. */
function configWidensScope(config: string, files: readonly string[], read: (path: string) => string | undefined, fromPackage = false): boolean {
  const fileSet = new Set(files);
  const seen = new Set<string>();
  const queue = [config];
  let manifests: Map<string, { path: string; manifest: { main?: unknown; exports?: unknown } }> | undefined;
  const workspaceManifests = () => {
    if (manifests !== undefined) return manifests;
    manifests = new Map();
    for (const file of files) {
      if (posix.basename(file) !== "package.json" || file.split("/").includes("node_modules")) continue;
      try {
        const parsed = JSON.parse(read(file) ?? "") as { name?: unknown; main?: unknown; exports?: unknown };
        if (typeof parsed.name === "string") manifests.set(parsed.name, { path: file, manifest: parsed });
      } catch { /* unreadable manifest: its package stays unresolved */ }
    }
    return manifests;
  };
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (seen.has(next)) continue;
    seen.add(next);
    const content = read(next);
    if (content === undefined) return true;
    if (widensScope(next, content, fromPackage)) return true;
    if (next.endsWith(".json")) continue;
    for (const match of content.matchAll(IMPORT_SPECIFIER)) {
      const specifier = match[1]!;
      if (!specifier.startsWith(".")) {
        if (NEUTRAL_BARE_IMPORT.test(specifier)) continue;
        // A workspace package's own entry is part of the configuration: read it like a relative module.
        const parts = specifier.split("/");
        const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
        const owner = workspaceManifests().get(name);
        if (owner === undefined) return true;
        const entry = workspaceEntry(owner.path, owner.manifest, `.${specifier.slice(name.length)}`, fileSet);
        if (entry === undefined) return true;
        queue.push(entry);
        continue;
      }
      const target = posix.normalize(posix.join(posix.dirname(next), specifier));
      const stem = target.replace(/\.[cm]?[jt]s$/, "");
      const resolved = [target, ...["ts", "mts", "cts", "js", "mjs", "cjs"].map((extension) => `${stem}.${extension}`), ...["ts", "js"].map((extension) => `${stem}/index.${extension}`)].find((candidate) => fileSet.has(candidate));
      if (resolved === undefined) return true;
      queue.push(resolved);
    }
  }
  return false;
}

/**
 * The package whose tests alone a configuration only its scripts name runs (#612). Vitest starts in the
 * package's directory and Jest in the configuration's, so nothing outside the package runs unless the
 * configuration says so. `undefined` when that is not certain, and for the repository root.
 */
function scriptConfigDirectory(config: string, packageDirectory: string, files: readonly string[], read: (path: string) => string | undefined): string | undefined {
  if (packageDirectory === "" || config.endsWith(".json")) return undefined;
  return configWidensScope(config, files, read, true) ? undefined : packageDirectory;
}

/**
 * The package directory whose tests a code runner configuration governs, when that is certain: a Vitest or
 * Jest configuration below the repository root that never names `include`, `dir`, `root`, `projects` and the
 * like, directly or through the relative modules it imports, runs the tests under its own directory and
 * nothing else. `undefined` when any of that is unknown, so the caller keeps its repository-wide fallback
 * (2026-12-16, #438: one package's setup file reached `packages/core`, and every core change ran every test).
 */
export function scopedConfigDirectory(config: string, files: readonly string[], read: (path: string) => string | undefined): string | undefined {
  if (!isRunnerConfig(config) || config.endsWith(".json")) return undefined;
  const directory = posix.dirname(config);
  if (directory === "." || directory === "") return undefined;
  return configWidensScope(config, files, read) ? undefined : directory;
}

const ALIAS_KEYS = new Set(["alias", "aliases", "moduleNameMapper"]);
/** Objects whose `include` and `exclude` choose files by path. A plugin's own options are not among them. */
const PATTERN_OWNERS = new Set(["test", "coverage", "typecheck", "benchmark"]);

/**
 * Path strings the code at `path` gives only as module aliases (`alias: { "@/server": resolve(__dirname, "./src/server") }`),
 * in place or through a variable of the same file. A configuration does not load an alias target: a test that
 * imports the alias does. The patterns of a test or coverage `include` and `exclude` are the same: they pick files and
 * load none (vuejs/core keeps `packages/runtime-core/src/profiling.ts` out of its coverage, and since CLI 0.3.112 every
 * change behind that file ran all 198 tests). A string that is also written anywhere else is left out.
 */
export function aliasOnlyPaths(path: string, content: string): string[] {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
  const variables = new Map<string, ts.Expression | undefined>();
  const regions = new Set<ts.Node>();
  const pending: ts.Expression[] = [];
  const keyOf = (name: ts.PropertyName) => ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : "";
  const ownerOf = (node: ts.Node): string => ts.isObjectLiteralExpression(node.parent) && ts.isPropertyAssignment(node.parent.parent) ? keyOf(node.parent.parent.name) : "";
  const scan = (node: ts.Node): void => {
    // Two variables of one name are not told apart, so neither is followed.
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) variables.set(node.name.text, variables.has(node.name.text) ? undefined : node.initializer);
    if (ts.isPropertyAssignment(node) && ALIAS_KEYS.has(keyOf(node.name))) pending.push(node.initializer);
    if (ts.isPropertyAssignment(node) && /^(?:include|exclude)$/.test(keyOf(node.name)) && PATTERN_OWNERS.has(ownerOf(node))) pending.push(node.initializer);
    if (ts.isShorthandPropertyAssignment(node) && ALIAS_KEYS.has(node.name.text)) pending.push(node.name);
    ts.forEachChild(node, scan);
  };
  scan(source);
  for (let region = pending.pop(); region; region = pending.pop()) {
    if (ts.isIdentifier(region)) {
      const value = variables.get(region.text);
      if (value && !regions.has(value)) pending.push(value);
      continue;
    }
    if (regions.has(region)) continue;
    regions.add(region);
    if (ts.isObjectLiteralExpression(region)) for (const property of region.properties) if (ts.isSpreadAssignment(property)) pending.push(property.expression);
  }
  const inside = new Set<string>();
  const elsewhere = new Set<string>();
  const collect = (node: ts.Node, aliased: boolean): void => {
    const within = aliased || regions.has(node);
    if (ts.isStringLiteralLike(node)) (within ? inside : elsewhere).add(node.text);
    ts.forEachChild(node, (child) => collect(child, within));
  };
  collect(source, false);
  return [...inside].filter((text) => !elsewhere.has(text));
}
