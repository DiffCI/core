// SPDX-License-Identifier: MIT
/**
 * Maps an import of a declared workspace package to that package's source files.
 *
 * Workspace packages commonly point `types`, `main` and `exports` at build output (2026-11-09, Sentry's
 * JavaScript SDK: `@sentry/server-utils` exports `./build/types/index.d.ts`). Before a build those files
 * do not exist and the import resolves nowhere; after `build:types` it resolves to a generated declaration
 * file that no source change ever touches. Either way the edge into the package's `src/` is lost, and a
 * selective plan would skip every downstream package.
 *
 * The mapping is exact or absent. A declaration entry maps to source only through a tsconfig in the
 * package root that states an output directory (`declarationDir` or `outDir`) containing the entry and either
 * a `rootDir`, or one package-contained common source directory for every input file that tsconfig declares.
 * In the latter case TypeScript uses that common directory as its default `rootDir`. `outDir/x.d.ts` becomes `rootDir/x.ts`
 * (or `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`) when that file exists. A package that explicitly emits to its
 * conventional `dist/` directory may also map an otherwise-unmappable `dist/x` entry when exactly one declared
 * source root produces that path (Vite and other bundlers do not always expose their source root through an
 * emitting tsconfig). Literal entry declarations in a package-local bundler config, and a conventional existing
 * source-file fallback that no declared source set contradicts, cover common bundler-only packages. An entry that is
 * itself a TypeScript source file is used as is. Anything else is unmapped, and the caller must fall back rather
 * than guess.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import ts from "typescript";

export interface WorkspacePackage {
  name: string;
  /** Repository-relative directory; never the repository root. */
  root: string;
}

/** One tsconfig's emit directories, repository-relative and inside the package. */
interface OutputDirectories {
  declarationDir: string | undefined;
  outDir: string | undefined;
  rootDir: string;
}

/** Source root and input files proven by one package-local tsconfig. */
interface DeclaredSourceDirectory {
  root: string;
  files: readonly string[];
}

/** A literal source entry declared by a package-local bundler configuration. `output` is the
 * object key used by tsup/tsdown/Vite/Rollup when the configuration gives one. */
interface BundlerEntry {
  source: string;
  output?: string;
}

type BundlerKind = "vite" | "tsup" | "tsdown" | "rollup";

const DECLARATION = /\.d\.([mc]?)ts$/;
const SOURCE = /\.([mc]?tsx?|[mc]?jsx?)$/;
const EMITTED = /\.([mc]?)jsx?$/;
/** Build output directories are never inferred to be workspace source roots. */
const CONVENTIONAL_OUTPUT_DIRECTORIES = new Set(["dist", "build", "out"]);
/** Test roots are never inferred as a package's public source; an explicit tsconfig root still wins. */
const CONVENTIONAL_TEST_DIRECTORIES = new Set(["test", "tests", "__tests__"]);

function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

/** Remove a source extension without treating a directory named `src` as an entry. */
function sourceStem(path: string): string {
  return path.replace(SOURCE, "");
}

/** An emitted JavaScript/declaration path's stem. Bundlers sometimes append `.cjs.js`, so peel
 * two JavaScript suffixes at most; source files never go through this helper. */
function emittedStem(path: string): string | undefined {
  const declaration = DECLARATION.exec(path);
  if (declaration) return path.slice(0, -declaration[0].length);
  let stem = path;
  let removed = false;
  for (let count = 0; count < 2; count += 1) {
    const suffix = EMITTED.exec(stem);
    if (!suffix) break;
    stem = stem.slice(0, -suffix[0].length);
    removed = true;
  }
  return removed ? stem : undefined;
}

function propertyName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined;
}

interface BundlerConfigHelpers {
  named: ReadonlySet<string>;
  namespaces: ReadonlySet<string>;
}

const BUNDLER_CONFIG_PACKAGES = new Set(["vite", "tsup", "tsdown", "rollup"]);

function knownBundlerRequire(expression: ts.Expression | undefined): boolean {
  if (expression === undefined || !ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)
    || expression.expression.text !== "require" || expression.arguments.length !== 1) return false;
  const packageName = literalText(expression.arguments[0]!);
  return packageName !== undefined && BUNDLER_CONFIG_PACKAGES.has(packageName);
}

/** Only helpers imported from the bundlers themselves may unwrap a config call. */
function bundlerConfigHelpers(file: ts.SourceFile): BundlerConfigHelpers {
  const named = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || !BUNDLER_CONFIG_PACKAGES.has(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      continue;
    }
    for (const element of bindings.elements) {
      const imported = element.propertyName?.text ?? element.name.text;
      if (imported === "defineConfig" || imported === "defineBuildConfig") named.add(element.name.text);
    }
  }
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!knownBundlerRequire(declaration.initializer)) continue;
      if (ts.isIdentifier(declaration.name)) {
        namespaces.add(declaration.name.text);
        continue;
      }
      if (!ts.isObjectBindingPattern(declaration.name)) continue;
      for (const element of declaration.name.elements) {
        const imported = element.propertyName ? propertyName(element.propertyName) : ts.isIdentifier(element.name) ? element.name.text : undefined;
        if ((imported === "defineConfig" || imported === "defineBuildConfig") && ts.isIdentifier(element.name)) named.add(element.name.text);
      }
    }
  }
  return { named, namespaces };
}

function isBundlerConfigCall(expression: ts.LeftHandSideExpression, helpers: BundlerConfigHelpers): boolean {
  if (ts.isIdentifier(expression)) return helpers.named.has(expression.text);
  return ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)
    && helpers.namespaces.has(expression.expression.text)
    && (expression.name.text === "defineConfig" || expression.name.text === "defineBuildConfig");
}

/** Strip syntax wrappers and a known imported `defineConfig`-style call without evaluating JavaScript. */
function configObject(expression: ts.Expression, helpers: BundlerConfigHelpers): ts.ObjectLiteralExpression | undefined {
  let value = expression;
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isTypeAssertionExpression(value)
    || ("isSatisfiesExpression" in ts && ts.isSatisfiesExpression(value))) {
    value = ts.isParenthesizedExpression(value) ? value.expression
      : ts.isAsExpression(value) || ts.isTypeAssertionExpression(value) ? value.expression
        : (value as ts.SatisfiesExpression).expression;
  }
  if (ts.isObjectLiteralExpression(value)) return value;
  if (!ts.isCallExpression(value) || value.arguments.length !== 1) return undefined;
  if (!isBundlerConfigCall(value.expression, helpers)) return undefined;
  return configObject(value.arguments[0]!, helpers);
}

function namedProperty(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  const property = object.properties.find((member): member is ts.PropertyAssignment => ts.isPropertyAssignment(member) && propertyName(member.name) === name);
  return property?.initializer;
}

function literalText(expression: ts.Expression): string | undefined {
  return ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression) ? expression.text : undefined;
}

function safeEntryPath(path: string): string | undefined {
  const normalized = posix.normalize(path.replace(/\\/g, "/").replace(/^\.\//, ""));
  return normalized && normalized !== "." && !normalized.startsWith("../") && !normalized.startsWith("/")
    && !/^[A-Za-z]:/.test(normalized) && !/[?*${}]/.test(normalized) ? normalized : undefined;
}

/** Literal string, string array, or named entry object. Any computed/spread form is deliberately ignored. */
function literalEntryValues(expression: ts.Expression): BundlerEntry[] {
  const one = literalText(expression);
  if (one !== undefined) {
    const source = safeEntryPath(one);
    return source ? [{ source }] : [];
  }
  if (ts.isArrayLiteralExpression(expression)) {
    const values = expression.elements.flatMap((element) => ts.isExpression(element) ? literalEntryValues(element) : []);
    return values.length === expression.elements.length ? values : [];
  }
  if (!ts.isObjectLiteralExpression(expression)) return [];
  const values: BundlerEntry[] = [];
  for (const member of expression.properties) {
    if (!ts.isPropertyAssignment(member)) return [];
    const output = propertyName(member.name);
    const sourceText = literalText(member.initializer);
    const source = sourceText === undefined ? undefined : safeEntryPath(sourceText);
    if (!output || !source) return [];
    values.push({ source, output });
  }
  return values;
}

/** ESM's `export default` and CommonJS's `module.exports` are the only config exports we evaluate. */
function bundledConfigExpression(file: ts.SourceFile): ts.Expression | undefined {
  const esm = file.statements.find((statement): statement is ts.ExportAssignment => ts.isExportAssignment(statement) && !statement.isExportEquals);
  if (esm) return esm.expression;
  for (const statement of file.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)
      || statement.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
    const left = statement.expression.left;
    if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === "module" && left.name.text === "exports") {
      return statement.expression.right;
    }
  }
  return undefined;
}

/**
 * Read only the literal entry forms documented by Vite, tsup/tsdown, and Rollup. This is not a
 * bundler evaluator: a function, spread, identifier, or computed entry returns no mapping.
 */
function literalBundlerEntries(source: string, bundler: BundlerKind): BundlerEntry[] {
  const file = ts.createSourceFile("bundler.config.ts", source, ts.ScriptTarget.Latest, true);
  const helpers = bundlerConfigHelpers(file);
  const expression = bundledConfigExpression(file);
  const root = expression ? configObject(expression, helpers) : undefined;
  if (!root) return [];
  // These option names are not interchangeable. For example Vite's root `input` is not its library
  // entry point, and Rollup's root `entry` may be an arbitrary plugin option (#389).
  const direct = bundler === "tsup" || bundler === "tsdown"
    ? namedProperty(root, "entry")
    : bundler === "rollup" ? namedProperty(root, "input") : undefined;
  const build = namedProperty(root, "build");
  const buildObject = build ? configObject(build, helpers) : undefined;
  const lib = buildObject ? namedProperty(buildObject, "lib") : undefined;
  const libObject = lib ? configObject(lib, helpers) : undefined;
  const viteEntry = libObject ? namedProperty(libObject, "entry") : undefined;
  return [...(direct ? literalEntryValues(direct) : []), ...(bundler === "vite" && viteEntry ? literalEntryValues(viteEntry) : [])];
}

export class WorkspaceSources {
  private readonly packages = new Map<string, WorkspacePackage>();
  private readonly manifests = new Map<string, Record<string, unknown> | undefined>();
  private readonly outputs = new Map<string, OutputDirectories[]>();
  private readonly sourceDirectories = new Map<string, DeclaredSourceDirectory[]>();
  private readonly bundlerEntriesByRoot = new Map<string, BundlerEntry[]>();
  private readonly subpathSources = new Map<string, string | undefined>();

  constructor(private readonly repoPath: string, workspaceRoots: Iterable<string>) {
    for (const root of workspaceRoots) {
      if (!root) continue;
      const name = this.manifest(root)?.name;
      if (typeof name === "string" && name && !this.packages.has(name)) this.packages.set(name, { name, root });
    }
  }

  get size(): number {
    return this.packages.size;
  }

  /** The workspace package whose directory holds a repository-relative path (the deepest one). */
  packageContaining(path: string): WorkspacePackage | undefined {
    let found: WorkspacePackage | undefined;
    for (const pkg of this.packages.values()) {
      if (path.startsWith(`${pkg.root}/`) && (!found || pkg.root.length > found.root.length)) found = pkg;
    }
    return found;
  }

  /** The workspace package a bare specifier names, and the export subpath (`.` or `./x`). */
  packageFor(specifier: string): { pkg: WorkspacePackage; subpath: string } | undefined {
    const parts = specifier.split("/");
    const nameParts = specifier.startsWith("@") ? 2 : 1;
    if (parts.length < nameParts || parts.slice(0, nameParts).some((part) => !part)) return undefined;
    const pkg = this.packages.get(parts.slice(0, nameParts).join("/"));
    if (!pkg) return undefined;
    const rest = parts.slice(nameParts).join("/");
    return { pkg, subpath: rest ? `./${rest}` : "." };
  }

  /** Repository-relative source file for an import of `subpath`, from the package manifest. Many files import
   * the same few entries and each lookup probes the disk, so an answer is found once per build. */
  sourceForSubpath(pkg: WorkspacePackage, subpath: string): string | undefined {
    const key = `${pkg.root}\0${subpath}`;
    if (!this.subpathSources.has(key)) this.subpathSources.set(key, this.findSourceForSubpath(pkg, subpath));
    return this.subpathSources.get(key);
  }

  private findSourceForSubpath(pkg: WorkspacePackage, subpath: string): string | undefined {
    const manifest = this.manifest(pkg.root);
    if (!manifest) return undefined;
    // A null export is an intentional denial, not an invitation to probe the package filesystem.
    // In particular Effect uses `./internal/*: null` beside `./*: ./src/*.ts`.
    if (this.blocksSubpath(pkg, subpath)) return undefined;
    const entry = entryTarget(manifest, subpath);
    if (entry === undefined && subpath !== ".") {
      // A deep import of a file path the manifest does not export, such as Sentry's
      // `@sentry/node/build/types/types` in a type import: map that file itself.
      const file = posix.normalize(posix.join(pkg.root, subpath));
      if (!file.startsWith(`${pkg.root}/`)) return undefined;
      for (const candidate of [file, `${file}.d.ts`, `${file}/index.d.ts`, `${file}.ts`, `${file}/index.ts`]) {
        const source = this.toSource(pkg, candidate);
        if (source) return source;
      }
      // Node also reads `pkg/src/util` as `src/util.js`, unless `exports` hides the package's files.
      return manifest.exports === undefined ? this.sourceForLoadedPath(pkg, file) : undefined;
    }
    // No entry field at all: Node loads the package's root index file.
    if (entry === undefined && manifest.exports === undefined) return this.sourceForLoadedPath(pkg, posix.join(pkg.root, "index"));
    if (!entry || entry.startsWith("/") || /^[A-Za-z]:/.test(entry)) return undefined;
    const target = posix.normalize(posix.join(pkg.root, entry));
    if (target !== pkg.root && !target.startsWith(`${pkg.root}/`)) return undefined;
    return this.toSource(pkg, target)
      ?? (manifest.exports === undefined ? this.sourceForLoadedPath(pkg, target) : undefined)
      ?? this.bundledSource(pkg, subpath, target);
  }

  /** Repository-relative source file for an import of the package's directory (`require("..")` in its `bin/`), which
   * loads `main`, or the index file without one, whatever `exports` says. */
  sourceForDirectory(pkg: WorkspacePackage): string | undefined {
    const main = this.manifest(pkg.root)?.main;
    const target = posix.normalize(posix.join(pkg.root, typeof main === "string" && main ? main : "index"));
    if (target !== pkg.root && !target.startsWith(`${pkg.root}/`)) return undefined;
    return this.toSource(pkg, target) ?? this.sourceForLoadedPath(pkg, target) ?? this.bundledSource(pkg, ".", target);
  }

  /** The source of a path written without its extension (`"main": "src/index"`, `pkg/src/util`), in Node's order:
   * the file with an extension, then the directory's index. Two different files at one step stay unmapped, because
   * which one loads depends on the runner. `exports` targets are exact in Node and never come here. */
  private sourceForLoadedPath(pkg: WorkspacePackage, targetRel: string): string | undefined {
    for (const stem of [targetRel, posix.join(targetRel, "index")]) {
      const sources = new Set<string>();
      for (const extension of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]) {
        const source = stem.startsWith(`${pkg.root}/`) ? this.toSource(pkg, stem + extension) : undefined;
        if (source) sources.add(source);
      }
      if (sources.size) return sources.size === 1 ? [...sources][0] : undefined;
    }
    return undefined;
  }

  /** A committed declaration file the manifest names for `subpath` as the package's own interface, such as
   * LobeHub's `@lobehub/desktop-ipc-typings` (`"exports": { ".": "./exports.d.ts" }`, beside its sources).
   * Build output never qualifies: the file must exist outside every output directory and must not be
   * ignored by Git, which build output a developer's checkout holds usually is. */
  handWrittenDeclaration(pkg: WorkspacePackage, subpath: string, isIgnored: (path: string) => boolean): string | undefined {
    const manifest = this.manifest(pkg.root);
    if (!manifest || this.blocksSubpath(pkg, subpath)) return undefined;
    const entry = entryTarget(manifest, subpath);
    if (!entry || entry.startsWith("/") || /^[A-Za-z]:/.test(entry) || !DECLARATION.test(entry)) return undefined;
    const target = posix.normalize(posix.join(pkg.root, entry));
    if (!target.startsWith(`${pkg.root}/`) || isIgnored(target)) return undefined;
    const isOutput = this.outputDirectories(pkg).some(({ declarationDir, outDir }) =>
      [declarationDir, outDir].some((directory) => directory && target.startsWith(`${directory}/`)));
    if (isOutput || target.startsWith(`${pkg.root}/dist/`)) return undefined;
    return existsSync(join(this.repoPath, target)) ? target : undefined;
  }

  /** Whether the manifest names a file for `subpath` that the package gitignores and a clean checkout therefore lacks:
   * GitBook's `@gitbook/emoji-codepoints` exports `./dist/index.ts`, which its `generate` script writes under a
   * `dist/` its own .gitignore lists. The import depends on generated output, not on an unmodelled module (#448).
   * A target that exists, or that nothing ignores, never qualifies. */
  generatedExportTarget(pkg: WorkspacePackage, subpath: string, isIgnored: (path: string) => boolean): boolean {
    const manifest = this.manifest(pkg.root);
    if (!manifest || this.blocksSubpath(pkg, subpath)) return false;
    const entry = entryTarget(manifest, subpath);
    if (!entry || entry.startsWith("/") || /^[A-Za-z]:/.test(entry)) return false;
    const target = posix.normalize(posix.join(pkg.root, entry));
    if (!target.startsWith(`${pkg.root}/`) || existsSync(join(this.repoPath, target))) return false;
    const parts = target.slice(pkg.root.length + 1).split("/");
    const candidates = [target];
    // A directory-only ignore (`dist`, `dist/`) matches the directory, not the files below it.
    for (let i = 1; i < parts.length; i++) candidates.push(`${pkg.root}/${parts.slice(0, i).join("/")}`);
    return candidates.some(isIgnored);
  }

  /** Whether package exports expressly blocks this subpath. A blocked import is unresolved at its
   * importer, rather than becoming an unmapped edge for every importer of the package. */
  blocksSubpath(pkg: WorkspacePackage, subpath: string): boolean {
    const manifest = this.manifest(pkg.root);
    if (!manifest || manifest.exports === undefined) return false;
    return exportNode(manifest.exports, subpath)?.entry === null;
  }

  /** Repository-relative non-code file (a stylesheet, JSON, an image) an `exports` entry names for `subpath`,
   * such as payloadcms/payload's `"./css/app.css": "./src/css/app.css"` in `@payloadcms/ui`. */
  assetForSubpath(pkg: WorkspacePackage, subpath: string): string | undefined {
    const manifest = this.manifest(pkg.root);
    const node = manifest?.exports === undefined ? undefined : exportNode(manifest.exports, subpath);
    if (!node) return undefined;
    for (const leaf of exportLeaves(node.entry, node.star)) {
      if (leaf.startsWith("/") || /^[A-Za-z]:/.test(leaf) || SOURCE.test(leaf) || DECLARATION.test(leaf)) continue;
      const target = posix.normalize(posix.join(pkg.root, leaf));
      if (target.startsWith(`${pkg.root}/`) && existsSync(join(this.repoPath, target))) return target;
    }
    return undefined;
  }

  /** Whether an import of `subpath` names anything: a manifest entry, or a file in the package. An import
   * that names nothing fails whether the package is installed or not. */
  names(pkg: WorkspacePackage, subpath: string): boolean {
    const manifest = this.manifest(pkg.root);
    if (!manifest) return true;
    if (this.blocksSubpath(pkg, subpath)) return false;
    if (manifest.exports === undefined ? subpath === "." : exportNode(manifest.exports, subpath)) return true;
    if (subpath === ".") return true;
    const file = posix.normalize(posix.join(pkg.root, subpath));
    return [file, `${file}.d.ts`, `${file}.ts`, `${file}.tsx`, `${file}.js`, `${file}/index.d.ts`, `${file}/index.ts`, `${file}/index.js`]
      .some((candidate) => existsSync(join(this.repoPath, candidate)));
  }

  /** Repository-relative source file for a file inside the package that TypeScript resolved to. */
  sourceForFile(pkg: WorkspacePackage, fileRel: string): string | undefined {
    return this.toSource(pkg, fileRel);
  }

  private toSource(pkg: WorkspacePackage, targetRel: string): string | undefined {
    const declaration = DECLARATION.exec(targetRel);
    const script = declaration ? null : EMITTED.exec(targetRel);
    const outputs = this.outputDirectories(pkg);
    for (const { declarationDir, outDir, rootDir } of outputs) {
      // Declarations live in declarationDir (or outDir); emitted JavaScript only in outDir.
      const directory = declaration ? declarationDir : script ? outDir : undefined;
      if (!directory || !targetRel.startsWith(`${directory}/`)) continue;
      const flavor = (declaration ?? script)![1];
      const stem = targetRel.slice(directory.length + 1).replace(declaration ? DECLARATION : EMITTED, "");
      const extensions = flavor ? [`.${flavor}ts`, `.${flavor}js`] : [".ts", ".tsx", ".js", ".jsx"];
      for (const extension of extensions) {
        const candidate = posix.join(rootDir, stem + extension);
        if (existsSync(join(this.repoPath, candidate))) return candidate;
      }
    }
    // A bundler can emit package sources through dist without the tsconfig that proves the source
    // root also naming an output directory. Require that the output-relative path has one, and only
    // one, matching input under a declared source root; never infer a layout directory (#383).
    const conventionalOutput = `${pkg.root}/dist`;
    if (outputs.some(({ outDir }) => outDir === conventionalOutput) && (declaration || script)
      && targetRel.startsWith(`${conventionalOutput}/`)) {
      const source = this.sourceForConventionalDist(pkg, targetRel, (declaration ?? script)!, outputs);
      if (source) return source;
    }
    if (declaration) return undefined;
    // Build output is never source, even when it exists on disk.
    if (outputs.some(({ declarationDir, outDir }) => [declarationDir, outDir].some((dir) => dir && targetRel.startsWith(`${dir}/`)))) return undefined;
    if (!SOURCE.test(targetRel)) return undefined;
    if (existsSync(join(this.repoPath, targetRel))) return targetRel;
    // A `.js` specifier naming a TypeScript source beside it, as TypeScript resolves it (2026-11-10:
    // payloadcms/payload exports `"types": "./src/exports/build-config.js"`, which exists only as `.ts`).
    if (script) {
      const stem = targetRel.slice(0, -script[0].length);
      const flavor = script[1];
      for (const extension of flavor ? [`.${flavor}ts`] : [".ts", ".tsx"]) {
        if (existsSync(join(this.repoPath, stem + extension))) return stem + extension;
      }
    }
    return undefined;
  }

  /** Map a conventional dist entry only through a uniquely proven source root and configured input. */
  private sourceForConventionalDist(
    pkg: WorkspacePackage,
    targetRel: string,
    suffix: RegExpExecArray,
    outputs: readonly OutputDirectories[],
  ): string | undefined {
    const outputDirectory = `${pkg.root}/dist`;
    const stem = targetRel.slice(`${outputDirectory}/`.length).slice(0, -suffix[0].length);
    const flavor = suffix[1];
    // Vite commonly produces .cjs/.mjs from ordinary .ts sources, unlike tsc's extension-preserving
    // emit, so include ordinary TypeScript/JavaScript candidates after the exact flavor.
    const extensions = flavor
      ? [`.${flavor}ts`, `.${flavor}js`, ".ts", ".tsx", ".js", ".jsx"]
      : [".ts", ".tsx", ".js", ".jsx"];
    const candidates = new Set<string>();
    const isOutput = (path: string) => outputs.some(({ declarationDir, outDir }) =>
      [declarationDir, outDir].some((directory) => directory && (path === directory || path.startsWith(`${directory}/`))));
    for (const { root, files } of this.sourceDirectories.get(pkg.root) ?? []) {
      for (const extension of extensions) {
        const candidate = posix.join(root, stem + extension);
        if (files.includes(candidate) && !isOutput(candidate) && existsSync(join(this.repoPath, candidate))) candidates.add(candidate);
      }
    }
    return candidates.size === 1 ? [...candidates][0] : undefined;
  }

  /**
   * Bundlers commonly publish a path that `tsc` never emits: `main: index.cjs`, Vite's
   * `dist/app.mjs`, or a tsup/tsdown named entry. Use only literal package-local config entries
   * and conventional source names; every candidate must be an existing source file and ties stay
   * unmapped. This intentionally supplements, never replaces, the exact tsconfig mapping above.
   */
  private bundledSource(pkg: WorkspacePackage, subpath: string, targetRel: string): string | undefined {
    const candidates = new Set<string>();
    const stem = emittedStem(targetRel);
    if (stem) {
      const dist = `${pkg.root}/dist/`;
      if (stem.startsWith(dist)) {
        const outputRelative = stem.slice(dist.length);
        // The artifact's relative path is meaningful, but the source directory name is not: use
        // the package's declared inputs, or its actual directories when it declares none. This
        // maps both `dist/x` and `dist/<source-root>/x` without assuming a particular layout.
        for (const source of this.conventionalSourcesAtStem(pkg, outputRelative, dist)) candidates.add(source);
      }
      const outputName = posix.basename(stem);
      const entries = this.bundlerEntries(pkg);
      const matching = entries.filter((entry) => entry.output === outputName || posix.basename(sourceStem(entry.source)) === outputName);
      for (const entry of matching) candidates.add(entry.source);
      // A bundler with one literal entry proves its root export even if it writes `index.cjs` at
      // package root rather than under its configured outDir (inngest-js and Backstage).
      if (subpath === "." && candidates.size === 0 && entries.length === 1) candidates.add(entries[0]!.source);
    }
    // A package-root artifact can likewise be backed by an existing source-root index, even when
    // a bundler renames it or the declaration output has a different directory structure.
    if (subpath === "." && candidates.size === 0) {
      const targetRelative = posix.relative(pkg.root, targetRel);
      const outputDirectory = targetRelative.includes("/") ? posix.join(pkg.root, targetRelative.split("/")[0]!) : undefined;
      for (const source of this.conventionalSourcesAtStem(pkg, "index", outputDirectory)) candidates.add(source);
    }
    return candidates.size === 1 ? [...candidates][0] : undefined;
  }

  /** Existing sources at a package-relative stem, with roots discovered from the package itself rather than assumed. */
  private conventionalSourcesAtStem(pkg: WorkspacePackage, stem: string, outputDirectory?: string): string[] {
    this.outputDirectories(pkg);
    const roots = new Set<string>([""]);
    for (const { root } of this.sourceDirectories.get(pkg.root) ?? []) {
      const relative = posix.relative(pkg.root, root);
      if (relative && !relative.startsWith("../") && !relative.startsWith("/")) roots.add(relative);
    }
    try {
      for (const entry of readdirSync(join(this.repoPath, pkg.root), { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== "node_modules" && !CONVENTIONAL_TEST_DIRECTORIES.has(entry.name.toLowerCase())) roots.add(entry.name);
      }
    } catch { /* an unreadable package contributes no discovered source roots */ }

    const ignored = new Set(CONVENTIONAL_OUTPUT_DIRECTORIES);
    if (outputDirectory !== undefined) ignored.add(posix.relative(pkg.root, outputDirectory).replace(/\/$/, ""));
    const sources = new Set<string>();
    for (const root of roots) {
      if (ignored.has(root)) continue;
      const candidateStem = root ? posix.join(root, stem) : stem;
      for (const source of this.sourcesAtStem(pkg, candidateStem)) {
        if (this.isDeclaredSourceOrUnconstrained(pkg, source)) sources.add(source);
      }
    }
    return [...sources];
  }

  /** A conventional layout fallback cannot override tsconfig input evidence that excludes the source. */
  private isDeclaredSourceOrUnconstrained(pkg: WorkspacePackage, source: string): boolean {
    // `bundledSource` follows `toSource`, but keep this helper self-contained if that ordering changes.
    this.outputDirectories(pkg);
    const directories = this.sourceDirectories.get(pkg.root) ?? [];
    return directories.length === 0 || directories.some(({ files }) => files.includes(source));
  }

  /** Existing source files at a package-relative stem, preserving extensions rather than guessing one. */
  private sourcesAtStem(pkg: WorkspacePackage, stem: string): string[] {
    const normalized = posix.normalize(stem).replace(/^\.\//, "");
    if (!normalized || normalized === "." || normalized.startsWith("../") || normalized.startsWith("/")) return [];
    const base = posix.join(pkg.root, sourceStem(normalized));
    if (!base.startsWith(`${pkg.root}/`)) return [];
    return [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
      .map((extension) => `${base}${extension}`)
      .filter((candidate) => existsSync(join(this.repoPath, candidate)));
  }

  /** Literal entries in package-local Vite, tsup, tsdown, and Rollup configs. */
  private bundlerEntries(pkg: WorkspacePackage): BundlerEntry[] {
    const cached = this.bundlerEntriesByRoot.get(pkg.root);
    if (cached) return cached;
    const entries: BundlerEntry[] = [];
    try {
      for (const name of readdirSync(join(this.repoPath, pkg.root)).filter((name) => /^(vite|tsup|tsdown|rollup)\.config\.[cm]?[jt]sx?$/.test(name)).sort()) {
        let source: string;
        try { source = readFileSync(join(this.repoPath, pkg.root, name), "utf8"); } catch { continue; }
        const bundler = /^(vite|tsup|tsdown|rollup)\./.exec(name)?.[1] as BundlerKind | undefined;
        if (!bundler) continue;
        for (const entry of literalBundlerEntries(source, bundler)) {
          for (const candidate of this.sourcesAtStem(pkg, entry.source)) entries.push({ source: candidate, ...(entry.output ? { output: entry.output } : {}) });
        }
      }
    } catch { /* an unreadable package declares no bundler entry */ }
    const unique = [...new Map(entries.map((entry) => [`${entry.output ?? ""}\0${entry.source}`, entry])).values()];
    this.bundlerEntriesByRoot.set(pkg.root, unique);
    return unique;
  }

  /** Output directories stated by tsconfig*.json files in the package root, with their rootDir. */
  private outputDirectories(pkg: WorkspacePackage): OutputDirectories[] {
    let found = this.outputs.get(pkg.root);
    if (found) return found;
    found = [];
    const sourceDirectories: DeclaredSourceDirectory[] = [];
    const directory = join(this.repoPath, pkg.root);
    let names: string[] = [];
    try {
      names = readdirSync(directory).filter((name) => /^tsconfig(\..+)?\.json$/.test(name)).sort();
    } catch { /* an unreadable package states no outputs */ }
    for (const name of names) {
      const file = toPosix(join(directory, name));
      const read = ts.readConfigFile(file, ts.sys.readFile);
      if (read.error) continue;
      // parseJsonConfigFileContent folds inherited include/files into config, so capture whether this
      // config itself declares its inputs before parsing it.
      const declaresOwnInputs = declaresInputs(read.config);
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, toPosix(directory), undefined, file);
      const options = parsed.options;
      const sourceFiles = parsed.fileNames
        .map((source) => this.relative(source))
        .filter((source): source is string => source !== undefined && source.startsWith(`${pkg.root}/`)
          && !DECLARATION.test(source) && SOURCE.test(source));
      const rootDir = this.relative(options.rootDir)
        ?? (declaresOwnInputs ? this.inferredRootDir(pkg, parsed.fileNames, options.composite === true) : undefined);
      // Every directory must stay inside the package; a rootDir elsewhere would map onto another package's files.
      const within = (path: string | undefined): path is string => path !== undefined && (path === pkg.root || path.startsWith(`${pkg.root}/`));
      if (!within(rootDir)) continue;
      const usable = (path: string | undefined) => (within(path) && path !== rootDir ? path : undefined);
      const outDir = usable(this.relative(options.outDir));
      const declarationDir = usable(this.relative(options.declarationDir ?? options.outDir));
      if (declaresOwnInputs && sourceFiles.some((source) => source.startsWith(`${rootDir}/`))) {
        sourceDirectories.push({ root: rootDir, files: sourceFiles });
      }
      if (outDir || declarationDir) found.push({ declarationDir, outDir, rootDir });
    }
    this.sourceDirectories.set(pkg.root, sourceDirectories);
    this.outputs.set(pkg.root, found);
    return found;
  }

  /** TypeScript's default rootDir is the common source directory, except for composite projects. Reproduce
   * that default only when this config declares its inputs and every configured source is inside this workspace package. This lets a package such
   * as GitBook's (`outDir: "dist"`, with its include rooted at `src`) map `dist/index.d.ts` back to `src/index.ts`
   * without guessing across a package boundary or a multi-root program. */
  private inferredRootDir(pkg: WorkspacePackage, fileNames: readonly string[], composite: boolean): string | undefined {
    if (composite) return undefined;
    const sources = fileNames
      .map((file) => this.relative(file))
      .filter((file): file is string => file !== undefined && SOURCE.test(file));
    if (!sources.length || sources.some((file) => !file.startsWith(`${pkg.root}/`))) return undefined;
    let common = posix.dirname(sources[0]!);
    for (const source of sources.slice(1)) {
      while (common !== pkg.root && !source.startsWith(`${common}/`)) common = posix.dirname(common);
      if (!source.startsWith(`${common}/`)) return undefined;
    }
    return common;
  }

  private relative(path: string | undefined): string | undefined {
    if (!path) return undefined;
    const root = toPosix(this.repoPath).replace(/\/$/, "");
    const value = posix.normalize(toPosix(path));
    if (value.toLowerCase() === root.toLowerCase()) return "";
    return value.toLowerCase().startsWith(`${root.toLowerCase()}/`) ? value.slice(root.length + 1) : undefined;
  }

  private manifest(root: string): Record<string, unknown> | undefined {
    if (this.manifests.has(root)) return this.manifests.get(root);
    let manifest: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(readFileSync(join(this.repoPath, root, "package.json"), "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) manifest = parsed;
    } catch { /* an unreadable manifest names no package */ }
    this.manifests.set(root, manifest);
    return manifest;
  }
}

/** A secondary tsconfig may inherit its input set for declaration-only or tooling work. Without an input
 * declaration of its own, it has not asserted a source root, so leave its output unmapped. */
function declaresInputs(config: unknown): boolean {
  return config !== null && typeof config === "object" && !Array.isArray(config)
    && (Object.hasOwn(config, "files") || Object.hasOwn(config, "include"));
}

/** The entry the manifest gives for `subpath`: the `types` target of its export (or a TypeScript source
 * target when it has none), else the top-level `types`/`typings` for the package root. */
function entryTarget(manifest: Record<string, unknown>, subpath: string): string | undefined {
  const exports = manifest.exports;
  if (exports === undefined) {
    if (subpath !== ".") return undefined;
    // Many workspace packages (Medusa providers among them) expose only `main: dist/index.js`.
    // A build-output main is just as meaningful as a types entry for an import edge, and still goes
    // through the same verified tsconfig/dist-to-src mapping below (#383).
    const entry = manifest.types ?? manifest.typings ?? manifest.module ?? manifest.main;
    return typeof entry === "string" ? entry : undefined;
  }
  const node = exportNode(exports, subpath);
  return node ? pickEntry(node.entry, node.star) : undefined;
}

/** The `exports` entry for `subpath` and the text its `*` stands for, or undefined when none matches. */
function exportNode(exports: unknown, subpath: string): { entry: unknown; star: string | undefined } | undefined {
  const isMap = exports !== null && typeof exports === "object" && !Array.isArray(exports);
  const keyed = isMap && Object.keys(exports as object).some((key) => key.startsWith("."));
  if (!keyed) return subpath === "." ? { entry: exports, star: undefined } : undefined;
  const map = exports as Record<string, unknown>;
  if (subpath in map) return { entry: map[subpath], star: undefined };
  // Subpath patterns: the longest matching prefix wins, as in Node.
  let best: { key: string; star: string; prefixLength: number; suffixLength: number } | undefined;
  for (const key of Object.keys(map)) {
    const star = key.indexOf("*");
    if (star < 0 || key.indexOf("*", star + 1) >= 0) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (subpath.length < prefix.length + suffix.length || !subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    // Node orders overlapping patterns by their longest prefix, then their longest suffix. The
    // suffix tie-break matters for a blocked `./internal/*.secret` beside `./internal/*`.
    if (!best || prefix.length > best.prefixLength || (prefix.length === best.prefixLength && suffix.length > best.suffixLength)) {
      best = { key, star: subpath.slice(prefix.length, subpath.length - suffix.length), prefixLength: prefix.length, suffixLength: suffix.length };
    }
  }
  return best ? { entry: map[best.key], star: best.star } : undefined;
}

/** Every string target of an `exports` entry, with `*` filled in. */
function exportLeaves(entry: unknown, star: string | undefined): string[] {
  const leaves: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node === "string") leaves.push(star === undefined ? node : node.split("*").join(star));
    else if (Array.isArray(node)) for (const item of node) walk(item);
    else if (node && typeof node === "object") for (const value of Object.values(node)) walk(value);
  };
  walk(entry);
  return leaves;
}

function pickEntry(entry: unknown, star: string | undefined): string | undefined {
  const fill = (value: string) => (star === undefined ? value : value.split("*").join(star));
  const leaves: Array<{ value: string; types: boolean }> = [];
  const walk = (node: unknown, types: boolean) => {
    if (typeof node === "string") leaves.push({ value: fill(node), types });
    else if (Array.isArray(node)) for (const item of node) walk(item, types);
    else if (node && typeof node === "object") for (const [key, value] of Object.entries(node)) walk(value, types || key === "types");
  };
  walk(entry, false);
  return leaves.find((leaf) => leaf.types)?.value
    ?? leaves.find((leaf) => DECLARATION.test(leaf.value))?.value
    ?? leaves.find((leaf) => /\.[mc]?tsx?$/.test(leaf.value))?.value
    // JavaScript only: mapped back through a tsconfig outDir, or used as is when it is source.
    ?? leaves.find((leaf) => EMITTED.test(leaf.value))?.value;
}
