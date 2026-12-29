import { createHash } from "node:crypto";
import { posix } from "node:path";

/**
 * `diffci deploy-plan` (DiffCI/core#347, docs/design/pipeline-impact.md phase 3).
 *
 * WHY. On the first measured repository about 83 production build-hours went to rebuilding and redeploying
 * Workers whose output the change could not have touched.
 *
 * WHAT. Finds each deploy target (a Wrangler config, a Dockerfile), builds the set of files its build reads
 * (the Worker entry and everything it imports in the dependency graph, its static assets, its configuration,
 * the manifests and lockfiles that decide what installs), and hashes the blob ids of that set into a build key.
 * A target is then:
 *   - `deploy`: an input changed, or DiffCI cannot say what the build reads;
 *   - `reuse`: no input changed (same build key as the base): promote the previous artifact, so the deploy
 *     still happens and is cheaper. This is the default for the production path;
 *   - `skip`: no input changed on a non-production preview (`--environment preview`).
 *
 * DOCKERFILES (2026-12-06, DentalPresence: 28 of 136 staging deploys changed nothing the image build reads). A
 * Dockerfile's inputs are the Dockerfile, its ignore file, and every file of the build context a `COPY` or `ADD`
 * source names, after `.dockerignore`. The key is computed at the base and at the head, so a deleted or newly
 * included file changes it. It does not need the dependency graph, so a full-suite fallback does not force a deploy.
 * The base image tags and the RUN commands are in the Dockerfile's text; what they fetch (a moving tag, `apk add`)
 * is taken as unchanged, as Docker's own layer cache takes it.
 *
 * GROUND RULES (#347). The production path is never skipped, only reused. A target DiffCI does not model always
 * deploys: a custom `build` command, extra module `rules`, an entry that is not a tracked file (it is probably
 * build output), an entry outside the dependency graph, or an unresolved or computed import inside the closure; for
 * a Dockerfile, a build argument (its value comes from the build command) that `diffci.json` `deployTargets` does
 * not declare, `ADD` from a URL or Git, a variable in a source, a bind mount of the context, `ONBUILD`, a heredoc
 * or a custom escape character, and a Dockerfile outside the repository root whose build context is not declared.
 * When the change cannot be analysed, or (for Wrangler targets) DiffCI fell back to the full suite, the target
 * deploys. This command only plans: it never deploys, builds or skips anything itself.
 */

export const DEPLOY_PLAN_SCHEMA = "diffci.deploy-plan.v1" as const;

export type DeployDecision = "deploy" | "reuse" | "skip";
export type DeployEnvironment = "production" | "preview";

export interface DeployTargetPlan {
  /** The target's config file; the id `--previous-key` names it by. */
  id: string;
  kind: "wrangler" | "dockerfile";
  config: string;
  /** The Worker's `name`, when the config states one. */
  name?: string;
  decision: DeployDecision;
  reason: string;
  /** Hash of the build's input files at the head. Publish it next to the artifact; absent when not modelled. */
  build_key?: string;
  /** The key `--previous-key` supplied for this target. */
  previous_key?: string;
  /** Changed input files (or the unmodelled cause), at most five. */
  evidence: string[];
  input_files?: number;
}

export interface DeployPlan {
  schema: typeof DEPLOY_PLAN_SCHEMA;
  mode: "observe";
  environment: DeployEnvironment;
  range?: { base_sha: string; head_sha: string };
  analysis: { status: string; reason?: string; mode?: string; fallback_reasons: string[] };
  targets: DeployTargetPlan[];
}

const WRANGLER_NAME = /^(?:wrangler(?:\.[^./]+)?|[a-z0-9_-]+wrangler)\.(?:toml|json|jsonc)$/i;
const DOCKERFILE_NAME = /^(?:Dockerfile(?:\..+)?|.+\.Dockerfile)$/;
const LOCKFILE_NAMES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];

export interface DiscoveredTarget {
  id: string;
  kind: "wrangler" | "dockerfile";
  config: string;
}

export function discoverDeployTargets(files: readonly string[]): DiscoveredTarget[] {
  const targets: DiscoveredTarget[] = [];
  for (const file of [...files].sort()) {
    if (file.split("/").includes("node_modules")) continue;
    const name = posix.basename(file);
    if (WRANGLER_NAME.test(name)) targets.push({ id: file, kind: "wrangler", config: file });
    else if (DOCKERFILE_NAME.test(name)) targets.push({ id: file, kind: "dockerfile", config: file });
  }
  return targets;
}

/** What a Wrangler config says about its build; `unmodelled` is why DiffCI cannot say what the build reads. */
export interface WranglerBuild {
  name?: string;
  main?: string;
  assetsDirectory?: string;
  migrationsDirectories: string[];
  tsconfig?: string;
  unmodelled?: string;
}

function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (inString) {
      out += char;
      if (char === "\\") out += text[++index] ?? "";
      else if (char === '"') inString = false;
    } else if (char === '"') { inString = true; out += char; }
    else if (char === "/" && text[index + 1] === "/") { while (index < text.length && text[index] !== "\n") index++; out += "\n"; }
    else if (char === "/" && text[index + 1] === "*") { index += 2; while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index++; index++; }
    else out += char;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

const RISKY_KEYS: Record<string, string> = {
  build: "a custom `build` command runs before the Worker bundles",
  rules: "module `rules` pull extra files into the bundle",
  find_additional_modules: "`find_additional_modules` pulls files into the bundle by search",
  base_dir: "`base_dir` changes where modules resolve from",
  no_bundle: "`no_bundle` uploads files as they are",
  wasm_modules: "`wasm_modules` pull extra files into the bundle",
  text_blobs: "`text_blobs` pull extra files into the bundle",
  data_blobs: "`data_blobs` pull extra files into the bundle",
};

function modelFromObject(config: Record<string, unknown>): WranglerBuild {
  const out: WranglerBuild = { migrationsDirectories: [] };
  const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
  out.name = text(config.name);
  out.main = text(config.main);
  out.tsconfig = text(config.tsconfig);
  const assets = config.assets;
  if (assets && typeof assets === "object") out.assetsDirectory = text((assets as Record<string, unknown>).directory);
  const site = config.site;
  if (site && typeof site === "object") out.assetsDirectory = out.assetsDirectory ?? text((site as Record<string, unknown>).bucket);
  const d1 = config.d1_databases;
  if (Array.isArray(d1)) {
    for (const database of d1) {
      const dir = database && typeof database === "object" ? text((database as Record<string, unknown>).migrations_dir) : undefined;
      out.migrationsDirectories.push(dir ?? "migrations");
    }
  }
  for (const [key, why] of Object.entries(RISKY_KEYS)) {
    const value = config[key];
    if (value !== undefined && value !== false && !(Array.isArray(value) && value.length === 0)) { out.unmodelled = why; break; }
  }
  const env = config.env;
  if (!out.unmodelled && env && typeof env === "object") {
    for (const [name, section] of Object.entries(env as Record<string, unknown>)) {
      if (!section || typeof section !== "object") continue;
      const keys = Object.keys(section as Record<string, unknown>);
      if (keys.some((key) => key === "main" || key === "assets" || key === "site" || key in RISKY_KEYS)) { out.unmodelled = `environment \`${name}\` overrides what the build reads`; break; }
    }
  }
  return out;
}

/** Just enough TOML for a Wrangler config: top-level keys, tables and arrays of tables with simple values. */
function tomlToObject(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;
  const unquote = (value: string): unknown => {
    const trimmed = value.replace(/\s+#.*$/, "").trim();
    const quoted = /^"((?:[^"\\]|\\.)*)"$|^'([^']*)'$/.exec(trimmed);
    if (quoted) return quoted[1] ?? quoted[2];
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    return trimmed.startsWith("[") ? [] : trimmed;
  };
  const enter = (path: string[], array: boolean): void => {
    let node = root;
    for (let index = 0; index < path.length; index++) {
      const key = path[index]!;
      const last = index === path.length - 1;
      const existing = node[key];
      if (last && array) {
        const list = Array.isArray(existing) ? existing as Record<string, unknown>[] : [];
        const item: Record<string, unknown> = {};
        list.push(item);
        node[key] = list;
        current = item;
        return;
      }
      const next = Array.isArray(existing) ? existing[existing.length - 1] as Record<string, unknown> : (existing && typeof existing === "object" ? existing as Record<string, unknown> : undefined);
      node = next ?? (node[key] = {}) as Record<string, unknown>;
    }
    current = node;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const table = /^\[\[([^\]]+)\]\]\s*(?:#.*)?$/.exec(line) ?? /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (table) { enter(table[1]!.split(".").map((part) => part.trim().replace(/^["']|["']$/g, "")), line.startsWith("[[")); continue; }
    const pair = /^([A-Za-z0-9_.-]+|"[^"]+")\s*=\s*(.*)$/.exec(line);
    if (pair) current[pair[1]!.replace(/^"|"$/g, "")] = unquote(pair[2]!);
  }
  return root;
}

export function parseWranglerBuild(path: string, text: string): WranglerBuild {
  try {
    const object = path.endsWith(".toml") ? tomlToObject(text) : JSON.parse(stripJsonComments(text)) as unknown;
    if (!object || typeof object !== "object" || Array.isArray(object)) return { migrationsDirectories: [], unmodelled: "the config is not an object" };
    return modelFromObject(object as Record<string, unknown>);
  } catch {
    return { migrationsDirectories: [], unmodelled: "the config could not be read" };
  }
}

export interface Closure {
  files: string[];
  unmodelled?: string;
}

export interface ClosureInput {
  config: string;
  build: WranglerBuild;
  /** Tracked files at the head. */
  files: readonly string[];
  /** Files the entry reaches through static imports in the dependency graph; undefined when it is not a graph node. */
  dependenciesOf: (file: string) => string[] | undefined;
  unresolved: ReadonlyArray<{ importer: string; specifier: string; computed?: boolean }>;
  /** What an entry outside the dependency graph imports (walkEntryImports); undefined when it was not walked. */
  entryImports?: (entry: string) => EntryImports | undefined;
}

const resolveFrom = (directory: string, path: string): string => posix.normalize(posix.join(directory, path.replace(/^\.\//, "")));

/** The entry a Wrangler config's build starts from, or undefined when it names none. */
export function wranglerEntry(config: string, build: WranglerBuild): string | undefined {
  if (build.unmodelled || !build.main) return undefined;
  return resolveFrom(posix.dirname(config) === "." ? "" : posix.dirname(config), build.main);
}

export type EntryImports = { files: string[] } | { unmodelled: string };

/** One import of a file, as Core's import extraction reports it. */
export interface EntryImportRef { specifier: string; computed?: boolean }

export interface EntryWalkInput {
  /** Tracked files at the head. */
  files: readonly string[];
  read: (path: string) => string | undefined;
  /** A graph node's transitive dependencies; undefined for a file the graph does not hold. */
  dependenciesOf: (file: string) => string[] | undefined;
  importsOf: (file: string, text: string) => Promise<readonly EntryImportRef[]>;
  /** Names of the repository's own packages (every tracked package.json): importing one is local code. */
  localPackages: ReadonlySet<string>;
}

const WALKED_SOURCE = /\.[cm]?[jt]sx?$/;
const RESOLVE_SUFFIXES = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".jsx", ".json"];

function resolveImport(importer: string, specifier: string, tracked: ReadonlySet<string>): string | undefined {
  const path = posix.normalize(posix.join(posix.dirname(importer), specifier));
  const typescript = /\.([cm]?)js$/.test(path) ? [path.replace(/\.([cm]?)js$/, ".$1ts"), path.replace(/\.js$/, ".tsx")] : [];
  for (const candidate of [path, ...typescript, ...RESOLVE_SUFFIXES.map((suffix) => path + suffix), ...RESOLVE_SUFFIXES.map((suffix) => `${path}/index${suffix}`)]) {
    if (tracked.has(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Everything a Worker entry the dependency graph does not hold reaches through its imports. Nothing imports a
 * Worker entry, so a tsconfig that includes only TypeScript leaves a `.js` entry, and the files only it imports,
 * outside the graph (DentalPresence: every Worker, 2026-12-07). The walk follows the entry's own imports until
 * each lands on a graph node, whose closure the graph already knows. An installed package or a runtime module
 * (`node:`, `cloudflare:`) adds nothing (the closure holds the manifests and lockfiles that decide it). A computed
 * or unresolved import, an absolute or aliased path, or an import of one of the repository's own packages is
 * unmodelled: the Worker deploys. Test selection is unaffected; this is only deploy-plan's view of the entry.
 */
export async function walkEntryImports(entry: string, input: EntryWalkInput): Promise<EntryImports> {
  const tracked = new Set(input.files);
  const reached = new Set<string>();
  const seen = new Set<string>([entry]);
  const pending = [entry];
  while (pending.length) {
    const file = pending.shift()!;
    const text = input.read(file);
    if (text === undefined) return { unmodelled: `${file} could not be read` };
    for (const ref of await input.importsOf(file, text)) {
      const specifier = ref.specifier;
      if (ref.computed) return { unmodelled: `computed import in ${file}` };
      if (/^(?:node|cloudflare|bun):/.test(specifier)) continue;
      if (specifier.startsWith("/") || /^[@~#]\/|^#/.test(specifier)) return { unmodelled: `unresolved import ${specifier} in ${file}` };
      if (!specifier.startsWith(".")) {
        const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]!;
        if (input.localPackages.has(name)) return { unmodelled: `${file} imports the repository's own package ${name}` };
        continue;
      }
      const target = resolveImport(file, specifier, tracked);
      if (!target) return { unmodelled: `unresolved import ${specifier} in ${file}` };
      if (seen.has(target)) continue;
      seen.add(target);
      reached.add(target);
      const known = input.dependenciesOf(target);
      if (known) for (const dependency of known) reached.add(dependency);
      else if (WALKED_SOURCE.test(target)) pending.push(target);
    }
  }
  return { files: [...reached].sort() };
}

/** The folder of static files a Wrangler config declares, or undefined when it names none or the repository root. */
export function wranglerAssetsDirectory(config: string, build: WranglerBuild): string | undefined {
  if (!build.assetsDirectory) return undefined;
  const directory = resolveFrom(posix.dirname(config) === "." ? "" : posix.dirname(config), build.assetsDirectory).replace(/\/+$/, "");
  return directory === "" || directory === "." || directory.startsWith("..") ? undefined : directory;
}

/** Everything a Wrangler target's build reads, or why DiffCI cannot tell. Anything unclear is unmodelled. */
export function wranglerClosure(input: ClosureInput): Closure {
  const { config, build } = input;
  if (build.unmodelled) return { files: [], unmodelled: build.unmodelled };
  const directory = posix.dirname(config) === "." ? "" : posix.dirname(config);
  const tracked = new Set(input.files);
  const closure = new Set<string>([config]);
  const assetsDirectory = build.assetsDirectory ? resolveFrom(directory, build.assetsDirectory) : undefined;
  if (!build.main && !assetsDirectory) return { files: [], unmodelled: "the config names neither a `main` entry nor an assets directory" };
  if (build.main) {
    const entry = resolveFrom(directory, build.main);
    if (!tracked.has(entry)) return { files: [], unmodelled: `entry ${entry} is not a tracked file (it may be build output)` };
    let reached = input.dependenciesOf(entry);
    if (!reached) {
      const walked = input.entryImports?.(entry);
      if (!walked) return { files: [], unmodelled: `entry ${entry} is outside the dependency graph` };
      if ("unmodelled" in walked) return { files: [], unmodelled: `entry ${entry} is outside the dependency graph and ${walked.unmodelled}` };
      reached = walked.files;
    }
    closure.add(entry);
    for (const file of reached) closure.add(file);
  }
  const prefixed = (root: string) => input.files.filter((file) => file.startsWith(`${root.replace(/\/+$/, "")}/`));
  if (assetsDirectory) for (const file of prefixed(assetsDirectory)) closure.add(file);
  for (const migrations of build.migrationsDirectories) for (const file of prefixed(resolveFrom(directory, migrations))) closure.add(file);
  if (build.tsconfig) {
    const tsconfig = resolveFrom(directory, build.tsconfig);
    if (tracked.has(tsconfig)) closure.add(tsconfig);
  }
  // The manifests and TypeScript settings along every closure file's path decide how it installs and compiles.
  const directories = new Set<string>(["", directory]);
  for (const file of closure) {
    let parent = posix.dirname(file);
    while (parent !== "." && parent !== "/") { directories.add(parent); parent = posix.dirname(parent); }
  }
  for (const dir of directories) {
    for (const name of ["package.json", "tsconfig.json", ".npmrc", "pnpm-workspace.yaml", ...LOCKFILE_NAMES]) {
      const file = dir ? `${dir}/${name}` : name;
      if (tracked.has(file)) closure.add(file);
    }
    for (const file of input.files) {
      if (posix.dirname(file) === (dir || ".") && /^tsconfig\..+\.json$/.test(posix.basename(file))) closure.add(file);
    }
  }
  // An import DiffCI cannot resolve (or a computed one) inside the closure means the closure is incomplete.
  const unresolved = input.unresolved.find((item) => closure.has(item.importer));
  if (unresolved) return { files: [], unmodelled: `${unresolved.computed ? "computed import" : `unresolved import ${unresolved.specifier}`} in ${unresolved.importer}` };
  return { files: [...closure].sort() };
}

/** A hash of every input file's blob id (`missing` for a file that is not there). Equal keys, same inputs. */
export function buildKey(files: readonly string[], blobOf: (path: string) => string | undefined): string {
  const hash = createHash("sha256").update("diffci-build-key-v1\n");
  for (const file of files) hash.update(`${file}\0${blobOf(file) ?? "missing"}\n`);
  return hash.digest("hex");
}

/** What a Dockerfile's build reads from its context, or why DiffCI cannot tell. */
export interface DockerBuild {
  /** `COPY`/`ADD` sources taken from the build context, relative to it. */
  sources: string[];
  /** Build arguments the Dockerfile declares, other than the platform ones BuildKit sets. */
  args: string[];
  unmodelled?: string;
}

const PLATFORM_ARGS = new Set(["TARGETPLATFORM", "TARGETOS", "TARGETARCH", "TARGETVARIANT", "BUILDPLATFORM", "BUILDOS", "BUILDARCH", "BUILDVARIANT"]);

function parseMountOptions(spec: string): Record<string, string> {
  const options: Record<string, string> = {};
  for (const part of spec.split(",")) {
    const at = part.indexOf("=");
    options[(at < 0 ? part : part.slice(0, at)).toLowerCase()] = at < 0 ? "" : part.slice(at + 1);
  }
  return options;
}

export function parseDockerfile(text: string): DockerBuild {
  const out: DockerBuild = { sources: [], args: [] };
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const directive = /^#\s*([A-Za-z]+)\s*=\s*(\S+)\s*$/.exec(line);
    if (!directive) break;
    if (directive[1]!.toLowerCase() === "escape" && directive[2] !== "\\") return { ...out, unmodelled: "a custom escape character" };
  }
  const instructions: string[] = [];
  let current = "";
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*#/.test(line) || (!current && !line.trim())) continue;
    if (line.endsWith("\\")) { current += `${line.slice(0, -1)} `; continue; }
    instructions.push(`${current}${line}`.trim());
    current = "";
  }
  if (current.trim()) instructions.push(current.trim());
  for (const instruction of instructions) {
    const keyword = (/^\S+/.exec(instruction)?.[0] ?? "").toUpperCase();
    const body = instruction.slice(keyword.length).trim();
    if (keyword === "ONBUILD") return { ...out, unmodelled: "ONBUILD instructions" };
    if ((keyword === "RUN" || keyword === "COPY" || keyword === "ADD") && /<<-?["']?[A-Za-z_]/.test(body)) return { ...out, unmodelled: `a heredoc in ${keyword}` };
    if (keyword === "ARG") {
      for (const word of body.split(/\s+/)) {
        const name = word.split("=")[0]!;
        if (name && !PLATFORM_ARGS.has(name) && !out.args.includes(name)) out.args.push(name);
      }
      continue;
    }
    if (keyword === "RUN") {
      for (const mount of body.matchAll(/--mount=(\S+)/g)) {
        const options = parseMountOptions(mount[1]!);
        if ((options.type ?? "bind") === "bind" && !options.from) return { ...out, unmodelled: "RUN --mount=type=bind reads the build context" };
      }
      continue;
    }
    if (keyword !== "COPY" && keyword !== "ADD") continue;
    let rest = body;
    let fromStage = false;
    for (let flag = /^--([a-z-]+)(?:=(\S*))?\s+/.exec(rest); flag; flag = /^--([a-z-]+)(?:=(\S*))?\s+/.exec(rest)) {
      if (flag[1] === "from") fromStage = true;
      rest = rest.slice(flag[0].length);
    }
    if (fromStage) continue;
    let words: string[];
    if (rest.startsWith("[")) {
      try { words = (JSON.parse(rest) as unknown[]).map(String); } catch { return { ...out, unmodelled: `${keyword} ${rest} could not be read` }; }
    } else words = rest.split(/\s+/).filter(Boolean);
    if (words.length < 2) return { ...out, unmodelled: `${keyword} ${rest} names no source` };
    for (const source of words.slice(0, -1)) {
      if (keyword === "ADD" && (/^[a-z][a-z0-9+.-]*:\/\//i.test(source) || /^git@/.test(source))) return { ...out, unmodelled: `ADD ${source} fetches from outside the repository` };
      if (source.includes("$")) return { ...out, unmodelled: `a variable in the ${keyword} source ${source}` };
      out.sources.push(source);
    }
  }
  return out;
}

/** A Go filepath.Match pattern with `**`, as `.dockerignore` and COPY sources use them. */
function dockerPattern(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") { if (pattern[index + 2] === "/") { source += "(?:.*/)?"; index += 2; } else { source += ".*"; index++; } }
    else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "[") { const end = pattern.indexOf("]", index + 1); if (end > index) { source += `[${pattern.slice(index + 1, end).replace(/^!/, "^")}]`; index = end; } else source += "\\["; }
    else source += /[.+^${}()|\\]/.test(char) ? `\\${char}` : char;
  }
  return new RegExp(`^${source}$`);
}

const cleanDockerPath = (path: string): string => posix.normalize(path.replace(/^\/+/, "")).replace(/\/+$/, "").replace(/^\.$/, "");

/** `.dockerignore`: a path is excluded when the last rule matching it or one of its parents excludes it. */
export function dockerignoreExcludes(text: string | undefined): (path: string) => boolean {
  const rules = (text ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).map((line) => {
    const negated = line.startsWith("!");
    return { negated, pattern: dockerPattern(cleanDockerPath(negated ? line.slice(1).trim() : line)) };
  });
  return (path) => {
    const parts = path.split("/");
    let excluded = false;
    for (const rule of rules) {
      for (let depth = 1; depth <= parts.length; depth++) {
        if (rule.pattern.test(parts.slice(0, depth).join("/"))) { excluded = !rule.negated; break; }
      }
    }
    return excluded;
  };
}

/** `diffci.json` `deployTargets`: [{ "target": "Dockerfile", "context": ".", "ignoreArgs": ["RELEASE_COMMIT"], "because": "…" }]. */
export interface DeployTargetDeclaration { context?: string; ignoreArgs: string[] }

export function deployTargetDeclarations(text: string | undefined): Map<string, DeployTargetDeclaration> {
  const result = new Map<string, DeployTargetDeclaration>();
  try {
    const config = JSON.parse(text ?? "") as { deployTargets?: unknown };
    for (const entry of Array.isArray(config.deployTargets) ? config.deployTargets : []) {
      const { target, context, ignoreArgs, because } = (entry ?? {}) as Record<string, unknown>;
      if (typeof target !== "string" || typeof because !== "string" || !because.trim()) continue;
      if (context !== undefined && typeof context !== "string") continue;
      const args = Array.isArray(ignoreArgs) ? ignoreArgs.filter((arg): arg is string => typeof arg === "string") : [];
      result.set(target, { ...(context !== undefined ? { context: cleanDockerPath(context) } : {}), ignoreArgs: args });
    }
  } catch { /* no diffci.json, or not JSON: nothing declared */ }
  return result;
}

export interface Tree {
  files: readonly string[];
  read: (path: string) => string | undefined;
}

/** Every file a Dockerfile build reads at one revision (the Dockerfile and ignore file first), or why DiffCI cannot tell. */
export function dockerInputs(tree: Tree, dockerfile: string, declaration?: DeployTargetDeclaration): Closure {
  const directory = posix.dirname(dockerfile) === "." ? "" : posix.dirname(dockerfile);
  const context = declaration?.context ?? (directory === "" ? "" : undefined);
  if (context === undefined) return { files: [], unmodelled: `its build context is not known: declare it in diffci.json deployTargets (target "${dockerfile}", context)` };
  const text = tree.read(dockerfile);
  if (text === undefined) return { files: [], unmodelled: `${dockerfile} could not be read` };
  const build = parseDockerfile(text);
  if (build.unmodelled) return { files: [], unmodelled: build.unmodelled };
  const undeclared = build.args.filter((arg) => !declaration?.ignoreArgs.includes(arg));
  if (undeclared.length) return { files: [], unmodelled: `build argument ${undeclared[0]} comes from the build command (declare it in diffci.json deployTargets ignoreArgs if it does not change what the image does)` };
  const tracked = new Set(tree.files);
  const prefix = context ? `${context}/` : "";
  const ignoreFile = [`${dockerfile}.dockerignore`, `${prefix}.dockerignore`].find((file) => tracked.has(file));
  const excluded = dockerignoreExcludes(ignoreFile ? tree.read(ignoreFile) : undefined);
  const contextFiles = tree.files.filter((file) => file.startsWith(prefix)).map((file) => file.slice(prefix.length)).filter((file) => !excluded(file));
  const sources = build.sources.map(cleanDockerPath);
  const inputs = sources.includes("")
    ? contextFiles
    : contextFiles.filter((file) => {
      const parts = file.split("/");
      return sources.some((source) => { const pattern = dockerPattern(source); return parts.some((_, depth) => pattern.test(parts.slice(0, depth + 1).join("/"))); });
    });
  return { files: [dockerfile, ...(ignoreFile ? [ignoreFile] : []), ...inputs.map((file) => `${prefix}${file}`).filter((file) => file !== dockerfile && file !== ignoreFile).sort()] };
}

function planDockerfile(input: DeployPlanInput, base: { id: string; kind: "dockerfile"; config: string }, previous: string | undefined): DeployTargetPlan {
  const previousField = previous ? { previous_key: previous } : {};
  if (!input.base) return { ...base, decision: "deploy", reason: input.blanket ?? "the change was not analysed", evidence: [], ...previousField };
  const declaration = deployTargetDeclarations(input.readHead("diffci.json")).get(base.id);
  const head = dockerInputs({ files: input.files, read: input.readHead }, base.config, declaration);
  if (head.unmodelled) return { ...base, decision: "deploy", reason: `DiffCI cannot say what this image build reads: ${head.unmodelled}`, evidence: [head.unmodelled], ...previousField };
  const before = dockerInputs(input.base, base.config, declaration);
  const key = buildKey(head.files, input.blobAtHead);
  const common = { ...base, build_key: key, input_files: head.files.length, ...previousField };
  if (previous && previous === key) return { ...common, decision: "reuse", reason: "the build key equals the published key: promote that image instead of rebuilding", evidence: [] };
  const changed = [...new Set([...head.files, ...before.files])].filter((file) => input.blobAtBase(file) !== input.blobAtHead(file)
    || head.files.includes(file) !== before.files.includes(file)).sort();
  if (before.unmodelled || buildKey(before.files, input.blobAtBase) !== key) {
    return { ...common, decision: "deploy", reason: before.unmodelled
      ? `the base's image build could not be modelled (${before.unmodelled})`
      : `${changed.length} file(s) the image build reads changed, such as ${changed[0] ?? base.config}`, evidence: changed.slice(0, 5) };
  }
  return input.environment === "preview"
    ? { ...common, decision: "skip", reason: "no file the image build reads changed and this is a preview: nothing to deploy", evidence: [] }
    : { ...common, decision: "reuse", reason: "no file the image build reads changed: promote the previous image instead of rebuilding (production is never skipped)", evidence: [] };
}

export interface DeployPlanInput {
  files: readonly string[];
  /** The base revision's files and contents; undefined when there is no analysed range. */
  base?: Tree;
  readHead: (path: string) => string | undefined;
  blobAtHead: (path: string) => string | undefined;
  blobAtBase: (path: string) => string | undefined;
  /** Undefined when the change was not analysed. */
  graph?: { dependenciesOf: (file: string) => string[] | undefined; entryImports?: (entry: string) => EntryImports | undefined };
  unresolved: ReadonlyArray<{ importer: string; specifier: string; computed?: boolean }>;
  /** Why every target must deploy (the change could not be analysed, or DiffCI fell back to the full suite). */
  blanket?: string;
  environment: DeployEnvironment;
  /** Published build keys by target id. */
  previousKeys?: Readonly<Record<string, string>>;
}

export function planDeployTargets(input: DeployPlanInput): DeployTargetPlan[] {
  return discoverDeployTargets(input.files).map((target): DeployTargetPlan => {
    const base = { id: target.id, kind: target.kind, config: target.config };
    const previous = input.previousKeys?.[target.id];
    if (target.kind === "dockerfile") return planDockerfile(input, { ...base, kind: "dockerfile" }, previous);
    if (input.blanket) return { ...base, decision: "deploy", reason: input.blanket, evidence: [], ...(previous ? { previous_key: previous } : {}) };

    const build = parseWranglerBuild(target.config, input.readHead(target.config) ?? "");
    const named = build.name ? { name: build.name } : {};
    const closure = input.graph
      ? wranglerClosure({
        config: target.config, build, files: input.files, dependenciesOf: input.graph.dependenciesOf, unresolved: input.unresolved,
        ...(input.graph.entryImports ? { entryImports: input.graph.entryImports } : {}),
      })
      : { files: [], unmodelled: "the change was not analysed" };
    if (closure.unmodelled) return { ...base, ...named, decision: "deploy", reason: `DiffCI cannot say what this build reads: ${closure.unmodelled}`, evidence: [closure.unmodelled] };

    const key = buildKey(closure.files, input.blobAtHead);
    // The closure lists the head's files, so an asset the change deleted is looked up at the base.
    const assets = wranglerAssetsDirectory(target.config, build);
    const removed = assets ? (input.base?.files ?? []).filter((file) => file.startsWith(`${assets}/`) && input.blobAtHead(file) === undefined) : [];
    const changed = [...closure.files.filter((file) => input.blobAtBase(file) !== input.blobAtHead(file)), ...removed];
    const common = { ...base, ...named, build_key: key, input_files: closure.files.length, ...(previous ? { previous_key: previous } : {}) };
    if (previous && previous === key) {
      return { ...common, decision: "reuse", reason: "the build key equals the published key: promote that artifact instead of rebuilding", evidence: changed.slice(0, 5) };
    }
    if (changed.length) {
      return { ...common, decision: "deploy", reason: `${changed.length} build input file(s) changed, such as ${changed[0]}`, evidence: changed.slice(0, 5) };
    }
    return input.environment === "preview"
      ? { ...common, decision: "skip", reason: "no input of this build changed and this is a preview: nothing to deploy", evidence: [] }
      : { ...common, decision: "reuse", reason: "no input of this build changed: promote the previous artifact instead of rebuilding (production is never skipped)", evidence: [] };
  });
}

export function formatDeployPlan(plan: DeployPlan): string {
  const lines = [`DiffCI deploy plan (${plan.mode}, ${plan.environment}): ${plan.targets.length} target(s)`];
  if (plan.analysis.status !== "OBSERVED") lines.push(`  analysis: ${plan.analysis.status}${plan.analysis.reason ? ` (${plan.analysis.reason})` : ""}; every target deploys`);
  for (const target of plan.targets) {
    lines.push(`  ${target.decision.toUpperCase().padEnd(6)} ${target.id}${target.name ? ` (${target.name})` : ""}: ${target.reason}`);
    if (target.build_key) lines.push(`         build key ${target.build_key.slice(0, 16)}${target.previous_key ? ` (published ${target.previous_key.slice(0, 16)})` : ""}`);
  }
  if (!plan.targets.length) lines.push("  no Wrangler config or Dockerfile found");
  return lines.join("\n");
}
