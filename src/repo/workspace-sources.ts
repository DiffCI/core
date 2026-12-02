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
 * emitting tsconfig). An entry that is itself a TypeScript source file is used as is. Anything else is unmapped,
 * and the caller must fall back rather than guess.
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

const DECLARATION = /\.d\.([mc]?)ts$/;
const SOURCE = /\.([mc]?tsx?|[mc]?jsx?)$/;
const EMITTED = /\.([mc]?)jsx?$/;

function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

export class WorkspaceSources {
  private readonly packages = new Map<string, WorkspacePackage>();
  private readonly manifests = new Map<string, Record<string, unknown> | undefined>();
  private readonly outputs = new Map<string, OutputDirectories[]>();
  private readonly sourceDirectories = new Map<string, DeclaredSourceDirectory[]>();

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

  /** Repository-relative source file for an import of `subpath`, from the package manifest. */
  sourceForSubpath(pkg: WorkspacePackage, subpath: string): string | undefined {
    const manifest = this.manifest(pkg.root);
    if (!manifest) return undefined;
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
      return undefined;
    }
    if (!entry || entry.startsWith("/") || /^[A-Za-z]:/.test(entry)) return undefined;
    const target = posix.normalize(posix.join(pkg.root, entry));
    if (target !== pkg.root && !target.startsWith(`${pkg.root}/`)) return undefined;
    return this.toSource(pkg, target);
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
  let best: { key: string; star: string } | undefined;
  for (const key of Object.keys(map)) {
    const star = key.indexOf("*");
    if (star < 0 || key.indexOf("*", star + 1) >= 0) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (subpath.length < prefix.length + suffix.length || !subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    if (!best || prefix.length > best.key.indexOf("*")) best = { key, star: subpath.slice(prefix.length, subpath.length - suffix.length) };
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
