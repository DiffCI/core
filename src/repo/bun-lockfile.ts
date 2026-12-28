// SPDX-License-Identifier: MIT
/** Text bun.lock v1 and v2 (#505). Only attribute changes outside dependency groups whose
 * installed contents depend on command links, nested copies, optional peers or the platform. */
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { LOCKFILE } from "./lockfiles.js";

type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);
const only = (value: RecordValue, keys: string[]) => Object.keys(value).every((key) => keys.includes(key));
const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const packageName = (name: unknown): name is string => typeof name === "string" && name.length <= 214
  && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name);
const version = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;

/** JSON.parse supplies the grammar. Tokenize first to reject duplicate keys (including escapes)
 * and allow comments and one trailing comma only in the lockfile. Never join tokens across trivia. */
function parse(text: string | undefined, lock = false): RecordValue | undefined {
  if (!text || Buffer.byteLength(text) > (lock ? 8 : 1) * 1024 * 1024 || text.includes("\ufffd")) return;
  const token = /"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[ \t\r\n]+|[{}[\],:]|[\w.+-]+/y;
  const keys: Set<string>[] = [];
  let json = "", last = "";
  try {
    while (token.lastIndex < text.length) {
      const part = token.exec(text)?.[0];
      if (!part) return;
      if (part.startsWith("/")) {
        if (!lock) return;
        continue;
      }
      if (/^\s/.test(part)) continue;
      if (lock && /^[-\d]/.test(part) && part !== "1" && part !== "2") return;
      if (part === "{" || part === "[") {
        if (keys.length === 64) return;
        keys.push(new Set());
      } else if (part === "}" || part === "]") {
        if (!keys.pop()) return;
      } else if (part === ":" && keys.length) {
        const key = JSON.parse(last);
        const scope = keys[keys.length - 1];
        if (typeof key !== "string" || scope.has(key)) return;
        scope.add(key);
      } else if (part === "," && (last === "," || last === "[" || last === "{")) return;
      // Defer commas so removing a trailing comma never copies the whole prefix.
      if (last === "," && (!lock || (part !== "}" && part !== "]"))) json += ",";
      if (part !== ",") json += " " + part;
      last = part;
    }
    if (last === ",") return;
    const value: unknown = JSON.parse(json);
    return object(value) ? value : undefined;
  } catch { return; }
}

// A unique key still cannot prove a request that disagrees with its resolution. Accept plain
// versions, simple caret/tilde ranges and wildcards, without interpreting tags, aliases or URLs.
function satisfies(request: string, resolved: string): boolean {
  if (request === "*" || request === resolved) return true;
  const lower = request.slice(1);
  if (!/^[~^]/.test(request) || !version.test(lower)) return false;
  const [major, minor, patch] = lower.split(".").map(Number);
  const [a, b, c] = resolved.split(".").map(Number);
  if (a !== major || b < minor || (b === minor && c < patch)) return false;
  if (request.startsWith("~")) return b === minor;
  return major > 0 || (b === minor && (minor > 0 || c === patch));
}

function requests(record: RecordValue): Map<string, string> | undefined {
  const result = new Map<string, string>();
  for (const field of fields) {
    if (!(field in record)) continue;
    const group = record[field];
    if (!object(group)) return;
    for (const [name, value] of Object.entries(group)) {
      if (!packageName(name) || typeof value !== "string" || result.has(name)) return;
      result.set(name, value);
    }
  }
  return result;
}

interface Revision {
  files: readonly string[];
  read: (path: string) => string | undefined;
  prefetch?: (paths: string[]) => void;
}

interface Entry {
  tuple: unknown[];
  resolved: string;
  edges: Map<string, string>;
}

function platform(value: unknown, allowed: string[]): boolean {
  const values = Array.isArray(value) ? value : [value];
  return values.length > 0 && values.length <= allowed.length && new Set(values).size === values.length
    && values.every((item) => typeof item === "string" && allowed.includes(item));
}

// Validate the recorded forms without looking at the planning machine's platform or installation.
function validMetadata(name: string, metadata: RecordValue, commands: Set<string>): boolean {
  if ("os" in metadata && !platform(metadata.os, ["darwin", "linux", "win32", "freebsd", "android"])) return false;
  if ("cpu" in metadata && !platform(metadata.cpu, ["arm64", "x64", "arm", "ia32", "ppc64", "s390x", "riscv64"])) return false;
  const { optionalPeers, peerDependencies, bin } = metadata;
  if ("optionalPeers" in metadata && (!Array.isArray(optionalPeers) || !optionalPeers.length || !object(peerDependencies)
    || new Set(optionalPeers).size !== optionalPeers.length
    || !optionalPeers.every((peer) => packageName(peer) && Object.hasOwn(peerDependencies, peer)))) return false;
  return !("bin" in metadata) || registerCommands(name, bin, commands);
}

function registerCommands(name: string, bin: unknown, commands: Set<string>): boolean {
  const bins = typeof bin === "string" ? { [posix.basename(name)]: bin } : bin;
  if (!object(bins) || !Object.keys(bins).length) return false;
  for (const [command, path] of Object.entries(bins)) {
    const key = command.toLowerCase().replace(/\.(?:cmd|exe|bat|ps1)$/, "");
    if (!/^\w[\w.-]*$/.test(command) || command.endsWith(".") || commands.has(key)
      || typeof path !== "string" || path.length > 1024
      || !path.replace(/^\.\//, "").split("/").every((part) => /^[\w@-][\w@.-]*$/.test(part))) return false;
    commands.add(key);
  }
  return true;
}

function snapshot({ files, read, prefetch }: Revision) {
  if (!files.includes("bun.lock") || files.some((path) => path !== "bun.lock" && (
    LOCKFILE.test(posix.basename(path)) || /^(?:\.?bunfig\.toml|\.npmrc|pnpm-workspace\.yaml|\.yarnrc(?:\.yml)?)$/.test(posix.basename(path))))) return;
  // Version 2 tightens validation for Git and off-registry tarballs. Neither is supported
  // here. Require the same format on both sides and an integrity pin for every registry tuple.
  const lock = parse(read("bun.lock"), true);
  if (!lock || !only(lock, ["lockfileVersion", "configVersion", "workspaces", "packages"])
    || (lock.lockfileVersion !== 1 && lock.lockfileVersion !== 2) || (lock.configVersion !== undefined && lock.configVersion !== 1)
    || !object(lock.workspaces) || !object(lock.packages)) return;
  const root = parse(read("package.json"));
  if (!root || (root.name !== undefined && !packageName(root.name))
    || (root.packageManager !== undefined && (typeof root.packageManager !== "string" || !/^bun@1\.\d+\.\d+$/.test(root.packageManager)))) return;
  const globs = root.workspaces === undefined ? [] : root.workspaces;
  if (!Array.isArray(globs) || globs.length > 128 || globs.some((glob) => typeof glob !== "string"
    || !/^(?:[\w@-]+\/)*(?:[\w@-]+|\*)$/.test(glob))) return;

  // Compare tracked membership on both sides. Unlisted manifests can introduce a second
  // dependency scope. Only simple literal directories and a final one-level '*' are supported.
  const paths = files.filter((path) => posix.basename(path) === "package.json");
  if (!paths.includes("package.json") || paths.length > 128 || paths.length !== Object.keys(lock.workspaces).length) return;
  const dirs = paths.map(posix.dirname).filter((dir) => dir !== ".");
  const members = new Set<string>();
  for (const glob of globs) {
    const matches = dirs.filter((dir) => glob === dir || (glob.endsWith("*") && posix.dirname(glob) === posix.dirname(dir)));
    if (!matches.length || matches.some((dir) => members.has(dir))) return;
    for (const dir of matches) members.add(dir);
  }
  if (members.size !== dirs.length) return;
  prefetch?.(paths);
  const links = new Map<string, string>();
  const importers = new Map<string, Map<string, string>>();
  const layout = new Map<string, RecordValue>();
  for (const path of paths) {
    const dir = posix.dirname(path);
    if (dir !== "." && (!/^[\w@-]+(?:\/[\w@-]+)*$/.test(dir)
      || dir.split("/").some((part) => /^(?:node_modules|dist|build|coverage|tmp|temp)$/.test(part))
      || dirs.some((parent) => dir.startsWith(parent + "/")))) return;
    const manifest = dir === "." ? root : parse(read(path));
    const key = dir === "." ? "" : dir;
    if (!Object.hasOwn(lock.workspaces, key)) return;
    const workspace = lock.workspaces[key];
    if (!manifest || !object(workspace) || !only(workspace, ["name", "version", ...fields])
      || ["trustedDependencies", "patchedDependencies", "overrides", "resolutions",
        "peerDependenciesMeta", "bundleDependencies", "bundledDependencies"].some((key) => key in manifest)
      || (dir !== "." && ("workspaces" in manifest || "packageManager" in manifest))
      || workspace.name !== manifest.name || workspace.version !== (dir === "." ? undefined : manifest.version)
      || (manifest.version !== undefined && (typeof manifest.version !== "string" || !version.test(manifest.version)))
      || (manifest.private !== undefined && typeof manifest.private !== "boolean")
      || (manifest.type !== undefined && manifest.type !== "module" && manifest.type !== "commonjs")
      || (manifest.main !== undefined && typeof manifest.main !== "string")
      || (manifest.scripts !== undefined && (!object(manifest.scripts) || Object.values(manifest.scripts).some((body) => typeof body !== "string")))) return;
    if (dir !== ".") {
      const name = workspace.name;
      if (!packageName(name) || links.has(name) || name === root.name) return;
      links.set(name, dir);
    }
    const deps = requests(manifest);
    if (!deps) return;
    importers.set(dir, deps);
    // Allow only requests of existing dependencies to change in workspace manifests.
    const rest = { ...manifest };
    for (const field of fields) {
      if (!isDeepStrictEqual(manifest[field], workspace[field])) return;
      if (field in rest) rest[field] = Object.keys(rest[field] as RecordValue).sort();
    }
    layout.set(dir, rest);
  }

  const packages = new Map<string, Entry>();
  const fixed = new Set<string>();
  const commands = new Set<string>();
  const nested = new Map<string, { key: string; parent: string }>();
  for (const [key, tuple] of Object.entries(lock.packages)) {
    if (!Array.isArray(tuple)) return;
    if (links.has(key)) {
      if (tuple.length !== 1 || tuple[0] !== `${key}@workspace:${links.get(key)}`) return;
      continue;
    }
    const [specifier, registry, metadata, integrity] = tuple;
    if (tuple.length !== 4 || typeof specifier !== "string" || registry !== ""
      || !object(metadata) || !only(metadata, ["dependencies", "optionalDependencies", "peerDependencies", "optionalPeers", "bin", "os", "cpu"])
      || typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(integrity)) return;
    const name = specifier.slice(0, specifier.lastIndexOf("@"));
    if (!packageName(name) || name === root.name || links.has(name) || !validMetadata(name, metadata, commands)) return;
    const resolved = specifier.slice(name.length + 1);
    const edges = requests(metadata);
    if (!version.test(resolved) || !edges) return;
    if (["bin", "optionalPeers", "os", "cpu"].some((field) => field in metadata)) fixed.add(key);
    if (key !== name) {
      // Use the full tuple name as the suffix. Both parent and child can be scoped.
      const parent = key.slice(0, -name.length - 1);
      if (!key.endsWith("/" + name) || !packageName(parent) || parent === name || nested.has(name) || edges.size) return;
      nested.set(name, { key, parent });
      fixed.add(name);
      fixed.add(key);
    }
    packages.set(key, { tuple, resolved, edges });
  }
  for (const name of links.keys()) if (!Object.hasOwn(lock.packages, name)) return;
  if (commands.size) {
    for (const manifest of layout.values()) {
      if ("bin" in manifest && (!packageName(manifest.name) || !registerCommands(manifest.name, manifest.bin, commands))) return;
    }
  }

  // One extra leaf version under an explicit registry parent. Reject orphaned or ambiguous
  // copies. The normal traversal below still has to reach and validate both resolutions.
  for (const [name, { key, parent }] of nested) {
    const owner = packages.get(parent);
    const outer = packages.get(name);
    const request = owner?.edges.get(name);
    const metadata = owner?.tuple[2];
    if (!owner || !outer || !request || !object(metadata) || !object(metadata.dependencies)
      || !Object.hasOwn(metadata.dependencies, name) || satisfies(request, outer.resolved)) return;
    owner.edges.delete(name);
    owner.edges.set(key, request);
  }

  // Every installed entry must be reachable from an importer, with all edges resolved. Links
  // stay local to the source graph. No registry package may silently resolve to a workspace.
  const direct = new Set<string>();
  for (const deps of importers.values()) {
    for (const [name, request] of deps) {
      if (links.has(name) && request === "workspace:*") continue;
      const entry = packages.get(name);
      if (!entry || !satisfies(request, entry.resolved)) return;
      direct.add(name);
    }
  }
  const reached = new Set(direct);
  for (const name of reached) {
    for (const [dependency, request] of packages.get(name)!.edges) {
      const entry = packages.get(dependency);
      if (!entry || !satisfies(request, entry.resolved)) return;
      reached.add(dependency);
    }
  }
  if (reached.size !== packages.size) return;
  return { packages, direct, importers, layout, fixed, commands: [...commands], format: lock.lockfileVersion, config: lock.configVersion };
}

export function bunLockImpact(base: Revision, head: Revision) {
  const before = snapshot(base);
  const after = snapshot(head);
  if (!before || !after || before.format !== after.format || before.config !== after.config || !isDeepStrictEqual(before.layout, after.layout)
    || !isDeepStrictEqual(before.importers.get("."), after.importers.get("."))) return;
  // Tuple equality ignores object key order. Don't assume a reordered bin map has the same default.
  if (!isDeepStrictEqual(before.commands, after.commands)) return;

  // Propagate changed (including added/removed) tuples back through both dependency graphs.
  // One pass over reverse edges covers shared dependencies and cycles without recursive descent.
  const parents = new Map<string, Set<string>>();
  const moved = new Set<string>();
  for (const state of [before, after]) {
    for (const [name, entry] of state.packages) {
      if (!isDeepStrictEqual(before.packages.get(name)?.tuple, after.packages.get(name)?.tuple)) moved.add(name);
      for (const child of entry.edges.keys()) {
        if (!parents.has(child)) parents.set(child, new Set());
        parents.get(child)!.add(name);
      }
    }
  }
  for (const name of moved) for (const parent of parents.get(name) ?? []) moved.add(parent);
  const dependencies = new Set([...moved].filter((name) => after.direct.has(name)));
  const declared = Object.fromEntries([...after.importers].map(([dir, deps]) => [dir, [...deps.keys()].sort()]));
  for (const [dir, deps] of after.importers) {
    for (const [name, request] of deps) {
      if (before.importers.get(dir)!.get(name) !== request) dependencies.add(name);
    }
  }
  // Keep both sides of each special entry's dependency group unchanged. A changed provider
  // can affect a peer consumer, and a changed descendant can alter a command without changing
  // its bin declaration. A workspace request can also change without moving a single tuple.
  const fixed = new Set([...before.fixed, ...after.fixed]);
  for (const name of fixed) {
    if (moved.has(name) || dependencies.has(name)) return;
    for (const parent of parents.get(name) ?? []) fixed.add(parent);
    for (const state of [before, after]) {
      for (const child of state.packages.get(name)!.edges.keys()) fixed.add(child);
    }
  }
  // Each inspected name requires a scan for scripts and tooling. Bound that work as well.
  if (new Set([...dependencies, ...moved]).size > 256) return;
  return { dependencies: [...dependencies].sort(), trees: [...moved].sort(), declared };
}
