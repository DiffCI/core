// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { posix } from "node:path";

import { LOCKFILE_NAMES } from "./lockfiles.js";
import { matchesGlob } from "./test-discovery.js";

/**
 * The build closure and build key (issue #346, docs/design/pipeline-impact.md "Input models for build and deploy").
 *
 * WHY. On the first measured repository the application image build is 42% of staging time on every commit,
 * docs-only commits included. A build whose inputs did not change builds the same output.
 *
 * WHAT. For each build target (a Next.js app, a Vite app, a Wrangler Worker, a Dockerfile) the closure is every
 * file the build reads: its entries and what they import in the dependency graph, the static asset directories
 * it copies, its configuration, the manifests, TypeScript settings and lockfiles along those paths. The key
 * hashes the blob id of every closure file. Equal keys mean the previous artifact can be reused.
 *
 * GROUND RULES. A skip must never come from a missing graph: whatever is not understood (an unresolved or
 * computed import in the closure, a custom build command, an unknown build context, a remote `ADD`) leaves the
 * target `unmodelled`, and an unmodelled target always builds. This module is pure: it reads no file and runs no
 * command; the caller supplies the tracked files, their text where needed, and the graph.
 */
export type BuildKind = "next" | "vite" | "wrangler" | "dockerfile";

export interface BuildTarget {
  /** The target's config file; stable across runs. */
  id: string;
  kind: BuildKind;
  config: string;
}

export interface BuildClosure {
  /** Sorted closure files; empty when unmodelled. */
  files: string[];
  /** Why DiffCI cannot say what the build reads, when it cannot. */
  unmodelled?: string;
}

export interface BuildClosureInput {
  /** Tracked files at the head, repository-relative posix paths. */
  files: readonly string[];
  /** A tracked file's text at the head. */
  read: (path: string) => string | undefined;
  /** Files an entry reaches through static imports; undefined when it is not a graph node. */
  dependenciesOf: (file: string) => string[] | undefined;
  unresolved: ReadonlyArray<{ importer: string; specifier: string; computed?: boolean }>;
  /** The build context of a nested Dockerfile, by its path, when the repository says (diffci.json). */
  dockerContexts?: Readonly<Record<string, string>>;
}

const NEXT_CONFIG = /^next\.config\.(?:js|mjs|cjs|ts|mts)$/;
const VITE_CONFIG = /^vite\.config\.(?:js|mjs|cjs|ts|mts)$/;
const WRANGLER_CONFIG = /^(?:wrangler(?:\.[^./]+)?|[a-z0-9_-]+wrangler)\.(?:toml|json|jsonc)$/i;
const DOCKERFILE = /^(?:Dockerfile(?:\..+)?|.+\.Dockerfile)$/;
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;

const dirOf = (path: string): string => (posix.dirname(path) === "." ? "" : posix.dirname(path));
const within = (directory: string, path: string): boolean => directory === "" || path === directory || path.startsWith(`${directory}/`);
const joinPath = (directory: string, path: string): string => posix.normalize(directory ? posix.join(directory, path) : path);

export function discoverBuilds(files: readonly string[]): BuildTarget[] {
  const targets: BuildTarget[] = [];
  for (const file of [...files].sort()) {
    if (file.split("/").includes("node_modules")) continue;
    const name = posix.basename(file);
    const kind: BuildKind | undefined = NEXT_CONFIG.test(name) ? "next" : VITE_CONFIG.test(name) ? "vite"
      : WRANGLER_CONFIG.test(name) ? "wrangler" : DOCKERFILE.test(name) ? "dockerfile" : undefined;
    if (kind) targets.push({ id: file, kind, config: file });
  }
  return targets;
}

/** Sibling configuration files that shape any JavaScript build in a directory. */
const BUILD_CONFIG_NAME = /^(?:postcss\.config\.[cm]?[jt]s|tailwind\.config\.[cm]?[jt]s|babel\.config\.[cm]?[jt]s|\.babelrc|\.browserslistrc|browserslist|\.npmrc|pnpm-workspace\.yaml|tsconfig(?:\..+)?\.json|jsconfig\.json|\.env(?:\..+)?|package\.json)$/;

/** Adds the manifests, lockfiles and build settings along every closure file's path, and checks the imports. */
function finish(closure: Set<string>, directory: string, input: BuildClosureInput): BuildClosure {
  const directories = new Set<string>(["", directory]);
  for (const file of closure) {
    let parent = dirOf(file);
    while (parent !== "") { directories.add(parent); parent = dirOf(parent); }
  }
  const byDirectory = new Map<string, string[]>();
  for (const file of input.files) {
    const parent = dirOf(file);
    if (!directories.has(parent)) continue;
    byDirectory.set(parent, [...(byDirectory.get(parent) ?? []), file]);
  }
  for (const dir of directories) {
    for (const file of byDirectory.get(dir) ?? []) {
      // Environment files, manifests, TypeScript settings and lockfiles beside any closure file (and the app's
      // root and the repository root) decide what is inlined, compiled and installed.
      const name = posix.basename(file);
      if (LOCKFILE_NAMES.includes(name) || BUILD_CONFIG_NAME.test(name)) closure.add(file);
    }
  }
  const bad = input.unresolved.find((item) => closure.has(item.importer));
  if (bad) return { files: [], unmodelled: `${bad.computed ? "computed import" : `unresolved import ${bad.specifier}`} in ${bad.importer}` };
  return { files: [...closure].sort() };
}

function reached(entries: readonly string[], input: BuildClosureInput, closure: Set<string>): string | undefined {
  for (const entry of entries) {
    const dependencies = input.dependenciesOf(entry);
    if (!dependencies) return `${entry} is outside the dependency graph`;
    closure.add(entry);
    for (const file of dependencies) closure.add(file);
  }
  return undefined;
}

function nextClosure(target: BuildTarget, input: BuildClosureInput): BuildClosure {
  const directory = dirOf(target.config);
  const closure = new Set<string>([target.config]);
  const roots = ["app", "pages", "src/app", "src/pages"].map((root) => joinPath(directory, root));
  const entries = input.files.filter((file) => SOURCE.test(file) && !file.split("/").includes("node_modules")
    && (roots.some((root) => within(root, file) && file !== root)
      || /^(?:src\/)?(?:middleware|instrumentation)\.[cm]?[jt]s$/.test(posix.relative(directory || ".", file))));
  if (!entries.length) return { files: [], unmodelled: "no Next.js app or pages directory was found" };
  const outside = reached(entries, input, closure);
  if (outside) return { files: [], unmodelled: outside };
  const pub = joinPath(directory, "public");
  for (const file of input.files) if (within(pub, file) && file !== pub) closure.add(file);
  return finish(closure, directory, input);
}

function viteClosure(target: BuildTarget, input: BuildClosureInput): BuildClosure {
  const directory = dirOf(target.config);
  const closure = new Set<string>([target.config]);
  const config = input.read(target.config) ?? "";
  // Library, SSR and custom Rollup inputs name entries the HTML does not; those builds are not modelled.
  if (/\b(?:lib|input|ssr|ssrManifest|rollupOptions|manualChunks)\b/.test(config)) return { files: [], unmodelled: "the Vite config sets library, SSR or Rollup options that name entries beyond index.html" };
  const pages = input.files.filter((file) => dirOf(file) === directory && file.endsWith(".html"));
  if (!pages.length) return { files: [], unmodelled: "no HTML entry beside the Vite config" };
  const entries: string[] = [];
  for (const page of pages) {
    closure.add(page);
    const html = input.read(page) ?? "";
    for (const match of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
      const source = match[1]!;
      if (/^(?:[a-z]+:)?\/\//i.test(source)) continue;
      const resolved = source.startsWith("/") ? joinPath(directory, source.slice(1)) : joinPath(dirOf(page), source);
      if (!input.files.includes(resolved)) return { files: [], unmodelled: `${page} loads ${source}, which is not a tracked file` };
      entries.push(resolved);
    }
    for (const match of html.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) {
      const href = match[1]!;
      if (/^(?:[a-z]+:)?\/\//i.test(href)) continue;
      const resolved = href.startsWith("/") ? joinPath(directory, href.slice(1)) : joinPath(dirOf(page), href);
      if (input.files.includes(resolved)) closure.add(resolved);
    }
  }
  const outside = reached(entries, input, closure);
  if (outside) return { files: [], unmodelled: outside };
  const pub = joinPath(directory, "public");
  for (const file of input.files) if (within(pub, file) && file !== pub) closure.add(file);
  return finish(closure, directory, input);
}

/** The pieces of a Wrangler config that decide what its build reads (JSON/JSONC or the TOML subset). */
function wranglerFields(config: string, text: string): { main?: string; assets?: string; migrations: string[]; tsconfig?: string; unmodelled?: string } {
  const out: { main?: string; assets?: string; migrations: string[]; tsconfig?: string; unmodelled?: string } = { migrations: [] };
  const risky = /["']?(?:build|rules|find_additional_modules|base_dir|no_bundle|wasm_modules|text_blobs|data_blobs)["']?\s*(?:=|:)\s*(?:\{|\[\s*\{|\[\s*"|true|"|\n|$)|^\s*\[\[?(?:build|rules|env\.[^\]]*\.(?:build|rules|assets|site))\]\]?\s*$/m;
  if (risky.test(text)) { out.unmodelled = "the config sets a custom build, module rules or an environment override of what the build reads"; return out; }
  const value = (key: string): string | undefined => new RegExp(`["']?${key}["']?\\s*[=:]\\s*["']([^"']+)["']`).exec(text)?.[1];
  out.main = value("main");
  out.tsconfig = value("tsconfig");
  out.assets = config.endsWith(".toml")
    ? /^\s*\[(?:assets|site)\][^[]*?(?:directory|bucket)\s*=\s*["']([^"']+)["']/m.exec(text)?.[1]
    : /["']?(?:assets|site)["']?\s*:\s*\{[^}]*?["']?(?:directory|bucket)["']?\s*:\s*["']([^"']+)["']/s.exec(text)?.[1];
  if (/d1_databases/.test(text)) out.migrations = [...text.matchAll(/migrations_dir["']?\s*[=:]\s*["']([^"']+)["']/g)].map((match) => match[1]!).concat(/migrations_dir/.test(text) ? [] : ["migrations"]);
  return out;
}

function wranglerClosure(target: BuildTarget, input: BuildClosureInput): BuildClosure {
  const directory = dirOf(target.config);
  const fields = wranglerFields(target.config, input.read(target.config) ?? "");
  if (fields.unmodelled) return { files: [], unmodelled: fields.unmodelled };
  if (!fields.main && !fields.assets) return { files: [], unmodelled: "the config names neither a `main` entry nor an assets directory" };
  const closure = new Set<string>([target.config]);
  if (fields.main) {
    const entry = joinPath(directory, fields.main.replace(/^\.\//, ""));
    if (!input.files.includes(entry)) return { files: [], unmodelled: `entry ${entry} is not a tracked file (it may be build output)` };
    const outside = reached([entry], input, closure);
    if (outside) return { files: [], unmodelled: outside };
  }
  const under = (root: string) => { for (const file of input.files) if (within(root, file) && file !== root) closure.add(file); };
  if (fields.assets) under(joinPath(directory, fields.assets.replace(/^\.\//, "")));
  for (const migrations of fields.migrations) under(joinPath(directory, migrations.replace(/^\.\//, "")));
  if (fields.tsconfig && input.files.includes(joinPath(directory, fields.tsconfig))) closure.add(joinPath(directory, fields.tsconfig));
  return finish(closure, directory, input);
}

/** Whether a repository-relative path is matched by a `.dockerignore` pattern list (later patterns win, `!` re-includes). */
function ignoredByDockerignore(path: string, patterns: readonly string[]): boolean {
  let ignored = false;
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = (negated ? raw.slice(1) : raw).replace(/^\/+/, "").replace(/\/+$/, "");
    if (!pattern) continue;
    // Patterns are anchored at the context root, as Docker reads them; `**/x` is how a pattern matches anywhere.
    if (matchesGlob(path, pattern) || matchesGlob(path, `${pattern}/**`)) ignored = !negated;
  }
  return ignored;
}

/** The context-relative sources of every COPY/ADD that copies from the build context. */
function dockerSources(text: string): { sources: string[]; unmodelled?: string } {
  const sources: string[] = [];
  const logical = text.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  for (const raw of logical) {
    const line = raw.trim();
    const instruction = /^(COPY|ADD|RUN)\s+(.*)$/i.exec(line);
    if (!instruction) continue;
    const keyword = instruction[1]!.toUpperCase();
    const rest = instruction[2]!;
    if (keyword === "RUN") {
      if (/--mount\b/.test(rest)) return { sources, unmodelled: "a RUN step mounts files from the build context" };
      continue;
    }
    if (rest.includes("<<")) return { sources, unmodelled: "a COPY/ADD uses a heredoc" };
    const words = rest.split(/\s+/).filter(Boolean);
    const flags = words.filter((word) => word.startsWith("--"));
    const args = words.filter((word) => !word.startsWith("--"));
    if (flags.some((flag) => /^--from=/.test(flag))) continue;
    if (args.length < 2) continue;
    for (const source of args.slice(0, -1)) {
      if (/^(?:https?|git):\/\//i.test(source) || /^[\w.-]+@[\w.-]+:/.test(source)) return { sources, unmodelled: "an ADD fetches remote content" };
      if (source.includes("$")) return { sources, unmodelled: "a COPY/ADD source uses a build argument" };
      sources.push(source);
    }
  }
  return { sources };
}

function dockerfileClosure(target: BuildTarget, input: BuildClosureInput): BuildClosure {
  const dockerfileDirectory = dirOf(target.config);
  const declared = input.dockerContexts?.[target.id];
  // The Dockerfile's directory is the context only at the repository root or when the repository says so; a
  // nested Dockerfile is often built from the root, and guessing wrong would skip a build that changed.
  if (declared === undefined && dockerfileDirectory !== "") return { files: [], unmodelled: "the build context of a nested Dockerfile is not declared" };
  const context = declared === undefined ? "" : declared === "." ? "" : declared.replace(/^\.\//, "").replace(/\/+$/, "");
  const text = input.read(target.config);
  if (text === undefined) return { files: [], unmodelled: "the Dockerfile could not be read" };
  const { sources, unmodelled } = dockerSources(text);
  if (unmodelled) return { files: [], unmodelled };
  const ignoreFile = joinPath(context, ".dockerignore");
  const ignoreText = input.read(ignoreFile);
  const patterns = (ignoreText ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const closure = new Set<string>([target.config]);
  if (ignoreText !== undefined) closure.add(ignoreFile);
  const inContext = input.files.filter((file) => within(context, file) && file !== context).map((file) => ({ file, relative: context ? file.slice(context.length + 1) : file }));
  for (const source of sources) {
    const clean = source.replace(/^\.\//, "").replace(/\/+$/, "");
    const everything = clean === "." || clean === "";
    for (const { file, relative } of inContext) {
      const matched = everything || relative === clean || relative.startsWith(`${clean}/`) || matchesGlob(relative, clean) || matchesGlob(relative, `${clean}/**`);
      if (matched && !ignoredByDockerignore(relative, patterns)) closure.add(file);
    }
  }
  return { files: [...closure].sort() };
}

/** What a build target reads, or why DiffCI cannot say. */
export function buildClosure(target: BuildTarget, input: BuildClosureInput): BuildClosure {
  switch (target.kind) {
    case "next": return nextClosure(target, input);
    case "vite": return viteClosure(target, input);
    case "wrangler": return wranglerClosure(target, input);
    case "dockerfile": return dockerfileClosure(target, input);
  }
}

/** A hash of every closure file's blob id (`missing` for a file that is not there). Equal keys, same inputs. */
export function buildKey(files: readonly string[], blobOf: (path: string) => string | undefined): string {
  const hash = createHash("sha256").update("diffci-build-key-v1\n");
  for (const file of files) hash.update(`${file}\0${blobOf(file) ?? "missing"}\n`);
  return hash.digest("hex");
}

export type BuildDecision = "build" | "reuse";

export interface BuildPlan {
  id: string;
  kind: BuildKind;
  config: string;
  decision: BuildDecision;
  reason: string;
  /** Absent when the build is not modelled. */
  key?: string;
  /** Changed closure files, at most five, or the unmodelled cause. */
  evidence: string[];
  input_files?: number;
}

export interface BuildPlanInput extends BuildClosureInput {
  blobAtHead: (path: string) => string | undefined;
  blobAtBase: (path: string) => string | undefined;
  /** Why every build must run (the change was not analysed, or a global fallback forced the full suite). */
  blanket?: string;
}

/** `build` or `reuse` for every build target; a build is reused only when its closure is modelled and unchanged. */
export function planBuilds(input: BuildPlanInput): BuildPlan[] {
  return discoverBuilds(input.files).map((target): BuildPlan => {
    const base = { id: target.id, kind: target.kind, config: target.config };
    if (input.blanket) return { ...base, decision: "build", reason: input.blanket, evidence: [] };
    const closure = buildClosure(target, input);
    if (closure.unmodelled) return { ...base, decision: "build", reason: `DiffCI cannot say what this build reads: ${closure.unmodelled}`, evidence: [closure.unmodelled] };
    const key = buildKey(closure.files, input.blobAtHead);
    const changed = closure.files.filter((file) => input.blobAtBase(file) !== input.blobAtHead(file));
    const common = { ...base, key, input_files: closure.files.length };
    return changed.length
      ? { ...common, decision: "build", reason: `${changed.length} build input file(s) changed, such as ${changed[0]}`, evidence: changed.slice(0, 5) }
      : { ...common, decision: "reuse", reason: "no input of this build changed: the previous artifact can be reused", evidence: [] };
  });
}
