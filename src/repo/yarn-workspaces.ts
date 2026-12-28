// SPDX-License-Identifier: MIT
/** Yarn workspace membership and attribution for an unchanged root manifest (#505). */
import { parseDocument } from "yaml";
import type { MovedPackages } from "./package-uses.js";
import { berryWorkspaceLock } from "./yarn-berry-lockfile.js";
import { classicWorkspaceLock, isExactVersion, isRegistryRequest } from "./yarn-lockfile.js";

export interface YarnWorkspace { name: string; direct: Record<string, string> }
type Workspaces = Map<string, YarnWorkspace>;
type Entries = Map<string, { version: string; edges: string[]; fingerprint: string; bins?: string[] }>;
const packageName = (selector: string) => selector.slice(0, selector.indexOf("@", 1));

/** Called after JSON.parse has accepted the file. Its last-key-wins behavior would hide
 * duplicate declarations, so also check the original mapping for duplicate keys. */
export function yarnWorkspaceManifest(content: string) {
  if (content.length > 1024 * 1024 || content.includes("\ufffd")) return undefined;
  try {
    const doc = parseDocument(content, { schema: "json", uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) return undefined;
    const pkg = JSON.parse(content);
    if (typeof pkg.name !== "string" || (pkg.version !== undefined && (typeof pkg.version !== "string" || !isExactVersion(pkg.version)))
      || (pkg.private !== undefined && typeof pkg.private !== "boolean")
      || (pkg.type !== undefined && pkg.type !== "commonjs" && pkg.type !== "module")
      || (pkg.main !== undefined && typeof pkg.main !== "string")
      || (pkg.scripts !== undefined && (!pkg.scripts || typeof pkg.scripts !== "object" || Array.isArray(pkg.scripts)
        || Object.values(pkg.scripts).some((body) => typeof body !== "string")))
      || ["overrides", "trustedDependencies", "patchedDependencies", "dependenciesMeta", "peerDependenciesMeta"].some((field) => field in pkg)) return undefined;
    return pkg as { name: string; workspaces?: unknown; private?: boolean; packageManager?: unknown };
  } catch { return undefined; }
}

/** Only literal directories and a single trailing segment wildcard. Resolve from Git paths,
 * never the installed node_modules tree. Overlapping declarations or missing members are ambiguous. */
export function yarnWorkspaceDirs(declaration: unknown, paths: string[]): string[] | undefined {
  const patterns = declaration && typeof declaration === "object" && Object.keys(declaration).join() === "packages"
    ? (declaration as { packages: unknown }).packages : declaration;
  if (!Array.isArray(patterns) || !patterns.length || patterns.length > 500) return undefined;
  const candidates = paths.filter((path) => path.endsWith("/package.json")).map((path) => path.slice(0, -"/package.json".length));
  const dirs = new Set<string>();
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || !/^(?:[a-zA-Z0-9_@-][\w.@-]*\/)*(?:[a-zA-Z0-9_@-][\w.@-]*|\*)$/.test(pattern)) return undefined;
    const matches = candidates.filter((dir) => pattern.endsWith("*")
      ? dir.slice(0, dir.lastIndexOf("/") + 1) === pattern.slice(0, -1) : dir === pattern);
    if (!matches.length) return undefined;
    for (const dir of matches) {
      if (dirs.has(dir) || dirs.size >= 500 || dir.split("/").some((part) =>
        !/^[a-zA-Z0-9_@-][\w.@-]*$/.test(part) || ["node_modules", "dist", "build", "coverage", "tmp", "temp"].includes(part))) return undefined;
      dirs.add(dir);
    }
  }
  if (dirs.size !== candidates.length || candidates.some((dir) => candidates.some((other) => dir.startsWith(other + "/")))) return undefined;
  return [...dirs].sort();
}

/** Prove compatibility only for ordinary numeric requests. A syntactically valid selector
 * alone doesn't prove that the lockfile resolved it within range. */
function accepts(request: string, version: string): boolean {
  if (request === version) return true;
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  if (request === "*") return true;
  const match = /^([~^]?)(\d+(?:\.\d+){0,2})$/.exec(request);
  if (!match) return false;
  const parts = match[2].split(".").map(Number);
  const [major, minor = 0, patch = 0] = parts;
  const [a, b, c] = version.split(".").map(Number);
  if (![major, minor, patch, a, b, c].every(Number.isSafeInteger) || a !== major || b < minor || (b === minor && c < patch)) return false;
  if (parts.length === 1) return true;
  if (match[1] === "^") return major > 0 || (b === minor && (minor > 0 || parts.length === 2 || c === patch));
  return b === minor && (match[1] === "~" || parts.length === 2 || c === patch);
}

/** A grouped selector shares one outgoing edge list. Visit each list once, even for cycles.
 * Reverse edges propagate a changed leaf to every request whose installed tree contains it. */
function movedSelectors(entries: Entries, roots: Set<string>, changed: Set<string>): Set<string> | undefined {
  const resolutions = new Map<string, string>();
  const aliases = new Map<string[], string[]>();
  const parents = new Map<string, string[][]>();
  const reached = new Set<string>();
  const queue = [...roots];
  while (queue.length) {
    const key = queue.pop()!;
    if (reached.has(key)) continue;
    const entry = entries.get(key);
    if (!entry) return undefined;
    const name = packageName(key);
    const request = key.slice(name.length + 1).replace(/^npm:/, "");
    if (!accepts(request, entry.version)) return undefined;
    const locator = `${name}@${entry.version}`;
    if (resolutions.has(locator) && resolutions.get(locator) !== entry.fingerprint) return undefined;
    resolutions.set(locator, entry.fingerprint);
    reached.add(key);
    const group = aliases.get(entry.edges);
    if (group) { group.push(key); continue; }
    aliases.set(entry.edges, [key]);
    for (const edge of entry.edges) {
      if (!parents.has(edge)) parents.set(edge, []);
      parents.get(edge)!.push(entry.edges);
      queue.push(edge);
    }
  }
  if (reached.size !== entries.size) return undefined;
  const moved = new Set<string>();
  for (const key of changed) if (entries.has(key)) moved.add(key);
  for (const key of moved) {
    for (const edges of parents.get(key) ?? []) {
      for (const parent of aliases.get(edges) ?? []) moved.add(parent);
      aliases.delete(edges);
    }
  }
  return moved;
}

/** A workspace has its own exact request per name. Classic doesn't record peers, so a change
 * anywhere still implicates every external root. Berry follows npm edges after checking peer stability. */
export function yarnWorkspaceLockImpact(oldLock: string, newLock: string, before: Workspaces, after: Workspaces, berry: boolean) {
  const local = new Map<string, string>();
  for (const [dir, { name }] of before) {
    if (local.has(name) || after.get(dir)?.name !== name || !/^(?:@[a-zA-Z0-9][\w.-]*\/)?[a-zA-Z0-9][\w.-]*$/.test(name)) return undefined;
    local.set(name, dir);
  }
  const declared: Record<string, string[]> = Object.create(null);
  const direct = new Set<string>();
  const affected = new Set<string>();
  const selector = (name: string, request: string) => `${name}@${berry ? "npm:" : ""}${request}`;
  const roots = [new Set<string>(), new Set<string>()];
  for (const [dir, workspace] of before) {
    const requests = [workspace.direct, after.get(dir)!.direct];
    const names = [...new Set(requests.flatMap(Object.keys))].sort();
    declared[dir] = names;
    for (const name of names) {
      const [oldRequest, newRequest] = requests.map((record) => record[name]);
      if (local.has(name)) {
        if (!berry || oldRequest !== newRequest || !["workspace:*", "workspace:^", "workspace:~", `workspace:${local.get(name)}`].includes(oldRequest)) return undefined;
        continue;
      }
      for (const [index, request] of [oldRequest, newRequest].entries()) {
        if (request === undefined) continue;
        if (!isRegistryRequest(request)) return undefined;
        roots[index].add(selector(name, request));
      }
      if (oldRequest !== newRequest) affected.add(name);
      direct.add(name);
    }
  }
  const a = berry ? berryWorkspaceLock(oldLock, before) : classicWorkspaceLock(oldLock);
  const b = berry ? berryWorkspaceLock(newLock, after) : classicWorkspaceLock(newLock);
  if (!a || !b || a.metadata !== b.metadata) return undefined;
  const keys = new Set([...a.entries.keys(), ...b.entries.keys()]);
  const changed = new Set<string>();
  const installed = new Set<string>();
  // A multiply resolved package can change its hoisted location even when the entries look stable (#439).
  const trees = new Set<string>();
  for (const key of keys) {
    const name = packageName(key);
    if (local.has(name)) return undefined;
    if (installed.has(name)) trees.add(name);
    installed.add(name);
    if (a.entries.get(key)?.fingerprint !== b.entries.get(key)?.fingerprint) changed.add(key);
  }
  for (const [index, lock] of [a, b].entries()) {
    const moved = movedSelectors(lock.entries, roots[index], changed);
    if (!moved) return undefined;
    for (const key of moved) {
      trees.add(packageName(key));
      if (roots[index].has(key)) affected.add(packageName(key));
    }
  }
  for (const name of affected) trees.add(name);
  const dependencies = !berry && affected.size ? direct : affected;
  // Impact checks scripts and tooling for each name, including moved transitives.
  // A Classic transitive may itself load a changed peer. Its undeclared consumer still
  // needs to run, even when its recorded tree did not move. That alone needn't force FULL.
  const inspect = !berry && affected.size ? installed : trees;
  if (new Set([...dependencies, ...inspect]).size > 256) return undefined;
  // Berry can link an executable even when the lock entry omits bin. A known
  // list for one version cannot stand in for a missing list on another.
  const movedPackages: MovedPackages = Object.create(null);
  for (const name of new Set([...dependencies, ...trees])) movedPackages[name] = { bins: [], versions: [] };
  const add = (list: string[] | null | undefined, value: string) => { if (list && !list.includes(value)) list.push(value); };
  for (const lock of [a, b]) {
    const entries: Entries = lock.entries;
    for (const [key, entry] of entries) {
      const moved = movedPackages[packageName(key)];
      if (!moved) continue;
      if (entry.bins?.length) {
        if (!moved.bins) return undefined;
        for (const bin of entry.bins) add(moved.bins, bin);
        delete moved.versions;
      } else {
        if (moved.bins?.length) return undefined;
        moved.bins = null;
        // Only a single version, in both locks, can be checked against the root manifest.
        // A nested copy or the version the change replaced may have other commands.
        add(moved.versions, entry.version);
        if (moved.versions && moved.versions.length > 1) delete moved.versions;
      }
    }
  }
  return { dependencies: [...dependencies].sort(), declared, movedPackages, trees: [...trees].sort(), inspect: [...inspect].sort() };
}
