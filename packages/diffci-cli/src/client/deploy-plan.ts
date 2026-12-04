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
 * GROUND RULES (#347). The production path is never skipped, only reused. A target DiffCI does not model always
 * deploys: a Dockerfile, a custom `build` command, extra module `rules`, an entry that is not a tracked file
 * (it is probably build output), an entry outside the dependency graph, or an unresolved or computed import
 * inside the closure. When the change cannot be analysed, or DiffCI fell back to the full suite, every target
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
}

const resolveFrom = (directory: string, path: string): string => posix.normalize(posix.join(directory, path.replace(/^\.\//, "")));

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
    const reached = input.dependenciesOf(entry);
    if (!reached) return { files: [], unmodelled: `entry ${entry} is outside the dependency graph` };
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

export interface DeployPlanInput {
  files: readonly string[];
  readHead: (path: string) => string | undefined;
  blobAtHead: (path: string) => string | undefined;
  blobAtBase: (path: string) => string | undefined;
  /** Undefined when the change was not analysed. */
  graph?: { dependenciesOf: (file: string) => string[] | undefined };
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
    if (input.blanket) return { ...base, decision: "deploy", reason: input.blanket, evidence: [], ...(previous ? { previous_key: previous } : {}) };
    if (target.kind === "dockerfile") return { ...base, decision: "deploy", reason: "Dockerfile builds are not modelled yet, so the image always deploys", evidence: [] };

    const build = parseWranglerBuild(target.config, input.readHead(target.config) ?? "");
    const named = build.name ? { name: build.name } : {};
    const closure = input.graph
      ? wranglerClosure({ config: target.config, build, files: input.files, dependenciesOf: input.graph.dependenciesOf, unresolved: input.unresolved })
      : { files: [], unmodelled: "the change was not analysed" };
    if (closure.unmodelled) return { ...base, ...named, decision: "deploy", reason: `DiffCI cannot say what this build reads: ${closure.unmodelled}`, evidence: [closure.unmodelled] };

    const key = buildKey(closure.files, input.blobAtHead);
    const changed = closure.files.filter((file) => input.blobAtBase(file) !== input.blobAtHead(file));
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
