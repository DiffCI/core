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
import { scriptConfigs } from "./script-configs.js";
import { posix } from "node:path";
import ts from "typescript";

/** Configuration keys whose values are files the runner loads around every test. */
const SETUP_KEYS = new Set([
  "setupFiles", "setupFilesAfterEnv", "globalSetup", "globalTeardown", "testEnvironment",
  "snapshotSerializers", "snapshotResolver", "testSequencer", "testResultsProcessor", "reporters",
]);

const RUNNER_CONFIG = /^(?:jest\.config|vitest\.config|vite\.config|vitest\.workspace|vitest\.projects)\.(?:[cm]?[jt]s|json)$/;
const CODE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/;

export interface RunnerSetupFiles {
  /** Repo-relative setup file -> the configuration that names it. */
  readonly named: ReadonlyMap<string, string>;
  /** Configurations with a setup key DiffCI could not read. */
  readonly unreadable: readonly string[];
  /** The files in `named` a configuration names or a setup file reaches through a runtime import. The rest
   * are reached only through `import type`/`export type`, which a type-stripping runner erases. */
  readonly runtime: ReadonlySet<string>;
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

/** Relative specifiers in `content`, each with whether any statement importing it survives type stripping. */
function relativeImports(content: string): Map<string, boolean> {
  const count = (pattern: RegExp) => {
    const counts = new Map<string, number>();
    for (const match of content.matchAll(pattern)) counts.set(match[1]!, (counts.get(match[1]!) ?? 0) + 1);
    return counts;
  };
  const typeOnly = count(TYPE_ONLY_IMPORT);
  for (const match of content.matchAll(BRACED_IMPORT)) {
    if (allInlineTypes(match[1]!)) typeOnly.set(match[2]!, (typeOnly.get(match[2]!) ?? 0) + 1);
  }
  return new Map([...count(RELATIVE_IMPORT)].map(([specifier, total]) => [specifier, total > (typeOnly.get(specifier) ?? 0)]));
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
  const unreadable: string[] = [];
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
  const record = (config: string, literals: string[], bases?: readonly string[]) => {
    const configDir = posix.dirname(config) === "." ? "" : posix.dirname(config);
    for (const literal of literals) {
      for (const candidate of candidatePaths(bases ?? [configDir], literal)) {
        const matches = fileSet.has(candidate) ? [candidate] : byStem.get(candidate) ?? [];
        for (const match of matches) if (!named.has(match)) named.set(match, config);
      }
    }
  };
  // Jest project configurations a runner configuration names join the scan (#480).
  const configs = files.filter((file) => (posix.basename(file) === "package.json" && !file.split("/").includes("node_modules")) || isRunnerConfig(file));
  const projectConfigs = new Set<string>();
  const vitestBases = new Map<string, string[]>();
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
      for (const literals of jsonConfigValues(scope)) record(isManifest ? `${file}#jest` : file, literals, bases);
      // A config only a script names (`jest --config test/jest-e2e.json`) has setup files too.
      const scripts = (isManifest ? (parsed as { scripts?: Record<string, unknown> } | null)?.scripts : undefined) ?? {};
      for (const runner of ["jest", "vitest"] as const) {
        for (const path of scriptConfigs(scripts, runner).keys()) {
          const config = posix.join(directory, path);
          if (!fileSet.has(config)) continue;
          // Its name does not show it is configuration, so a change to it, or to a config it extends, counts
          // like one to a setup file, even when the change is what stops it from naming any test.
          if (!isRunnerConfig(config) && !named.has(config)) named.set(config, `${file}#scripts`);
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
      record(file, literals, jest?.bases ?? vitestBases.get(file));
    }
  }
  // Setup files often sit outside the dependency graph's source roots (`test/setup.ts`), so the modules
  // they import are followed here too: relative specifiers only, resolved like the graph resolves them.
  const runtime = new Set(named.keys());
  const queue = [...named.keys()];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const content = read(next);
    if (content === undefined) continue;
    for (const [specifier, atRuntime] of relativeImports(content)) {
      const target = posix.normalize(posix.join(posix.dirname(next), specifier));
      const stem = target.replace(/\.[cm]?js$/, "");
      const resolved = fileSet.has(target) ? [target] : byStem.get(stem) ?? [];
      for (const file of resolved) {
        const promoted = atRuntime && runtime.has(next) && !runtime.has(file);
        if (promoted) runtime.add(file);
        if (named.has(file)) {
          // Reached first through types only: walk it again now that its own imports run.
          if (promoted) queue.push(file);
          continue;
        }
        named.set(file, named.get(next)!);
        queue.push(file);
      }
    }
  }
  return { named, unreadable: unreadable.sort(), runtime };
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

/** Whether a configuration names one of the widening keys outside `coverage`, which selects no test. */
function widensScope(path: string, content: string): boolean {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const keyOf = (node: ts.PropertyName | ts.Node): string | undefined => ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : undefined;
  const visit = (node: ts.Node): boolean => {
    if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) ) {
      const key = keyOf(node.name);
      if (key === "coverage") return false;
      if (key !== undefined && SCOPE_WIDENING_KEYS.has(key)) return true;
    }
    return ts.forEachChild(node, (child) => visit(child) || undefined) === true;
  };
  return visit(source);
}
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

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
    if (content === undefined) return undefined;
    if (widensScope(next, content)) return undefined;
    for (const match of content.matchAll(IMPORT_SPECIFIER)) {
      const specifier = match[1]!;
      if (!specifier.startsWith(".")) {
        if (NEUTRAL_BARE_IMPORT.test(specifier)) continue;
        // A workspace package's own entry is part of the configuration: read it like a relative module.
        const parts = specifier.split("/");
        const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
        const owner = workspaceManifests().get(name);
        if (owner === undefined) return undefined;
        const entry = workspaceEntry(owner.path, owner.manifest, `.${specifier.slice(name.length)}`, fileSet);
        if (entry === undefined) return undefined;
        queue.push(entry);
        continue;
      }
      const target = posix.normalize(posix.join(posix.dirname(next), specifier));
      const stem = target.replace(/\.[cm]?[jt]s$/, "");
      const resolved = [target, ...["ts", "mts", "cts", "js", "mjs", "cjs"].map((extension) => `${stem}.${extension}`), ...["ts", "js"].map((extension) => `${stem}/index.${extension}`)].find((candidate) => fileSet.has(candidate));
      if (resolved === undefined) return undefined;
      queue.push(resolved);
    }
  }
  return directory;
}
