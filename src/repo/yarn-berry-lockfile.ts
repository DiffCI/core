// SPDX-License-Identifier: MIT
/**
 * Conservative Berry npm candidates, gated separately on an explicit node-modules linker.
 * Like Classic, a semantic change widens to every direct dependency: the lockfile does not record
 * the installed hoisting layout. Unknown formats, protocols, fields and missing edges fail closed.
 * A lone workspace:. record describes the project itself, not a workspace dependency; when present
 * it must agree with the manifest. In a workspace install every local locator must be accounted for.
 */
import { parseDocument, visit } from "yaml";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { binNames, type MovedPackages } from "./package-uses.js";
import { isExactVersion, isRegistryRequest, movedNames, selectorName } from "./yarn-lockfile.js";

type Direct = Readonly<Record<string, string>>;
type RecordMap = Map<string, unknown>;
interface Entry { version: string; edges: string[]; fingerprint: string; bins: string[] }
interface Lock { entries: Map<string, Entry>; metadata: string; project?: string }
const NAME = /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const record = (value: unknown): value is RecordMap => value instanceof Map && [...value.keys()].every((key) => typeof key === "string");

function yaml(content: string | undefined): RecordMap | undefined {
  if (!content || content.length > 8 * 1024 * 1024) return undefined;
  const lines = content.split(/\r?\n/);
  if (lines.length > 100_000 || lines.some((line) => line.length > 16_384)) return undefined;
  try {
    const doc = parseDocument(content, { uniqueKeys: true });
    if (doc.errors.length || doc.warnings.length) return undefined;
    let unsupported = false;
    visit(doc, { Node(_key, node, path) { if (node.anchor || node.tag || path.length > 20) unsupported = true; }, Alias() { unsupported = true; } });
    if (unsupported) return undefined;
    const value: unknown = doc.toJS({ mapAsMap: true, maxAliasCount: 0 });
    return record(value) ? value : undefined;
  } catch { return undefined; }
}

/** Do not interpolate environment-dependent settings or silently ignore additional configuration.
 * Yarn reads environment keys case-insensitively, including YARN_RC_FILENAME and plugin overrides.
 * The caller must analyze in the environment in which the selected tests will run. */
export function berryNodeModulesConfig(content: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (Object.keys(env).some((key) => /^yarn_/i.test(key) && env[key] !== undefined)) return false;
  const config = yaml(content);
  return !!config && config.size === 1 && config.get("nodeLinker") === "node-modules";
}

/** The project file overrides the linker, but inherited config can still inject plugins or change
 * resolution. This first subset requires a standalone checkout without those additional inputs. */
export function berryRuntimeConfig(repoPath: string | undefined): boolean {
  try {
    const root = realpathSync(repoPath ?? process.cwd());
    const configPath = join(root, ".yarnrc.yml");
    const configStat = lstatSync(configPath);
    if (!configStat.isFile() || configStat.size > 65_536 || !berryNodeModulesConfig(readFileSync(configPath, "utf8"))) return false;
    const extra = new Set([join(root, ".env.yarn"), join(homedir(), ".yarnrc.yml")]);
    let parent = dirname(root);
    while (true) {
      extra.add(join(parent, ".yarnrc.yml"));
      if (dirname(parent) === parent) break;
      parent = dirname(parent);
    }
    extra.delete(join(root, ".yarnrc.yml"));
    for (const path of extra) {
      try { lstatSync(path); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; }
    }
    return true;
  } catch { return false; }
}

function descriptor(name: string, request: string): string | undefined {
  const range = request.startsWith("npm:") ? request.slice(4) : request;
  return NAME.test(name) && isRegistryRequest(range) ? `${name}@npm:${range}` : undefined;
}

function selectors(key: string): string[] | undefined {
  const values = key.split(/, */);
  let packageName: string | undefined;
  for (const value of values) {
    const separator = value.indexOf("@", value.startsWith("@") ? 1 : 0);
    const name = value.slice(0, separator);
    const request = value.slice(separator + 1);
    if (separator < 1 || !request.startsWith("npm:") || descriptor(name, request) !== value || (packageName !== undefined && packageName !== name)) return undefined;
    packageName = name;
  }
  return values;
}

function dependencies(value: unknown): Map<string, string> | undefined {
  if (value === undefined) return new Map();
  if (!record(value)) return undefined;
  const result = new Map<string, string>();
  for (const [name, request] of value) {
    if (typeof request !== "string") return undefined;
    const key = descriptor(name, request);
    if (!key) return undefined;
    result.set(name, key);
  }
  return result;
}

const sorted = (map: Map<string, unknown>) => [...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
function parse(content: string | undefined, direct: Direct, projectName?: string): Lock | undefined {
  const raw = yaml(content);
  return raw && parseEntries(raw, direct, projectName);
}

/** Match the local records against manifests before parsing the remaining registry graph.
 * A key can group the canonical locator with requests such as "lib@workspace:*". */
export function berryWorkspaceLock(content: string, workspaces: ReadonlyMap<string, { name: string; direct: Direct }>): Lock | undefined {
  const raw = yaml(content);
  if (!raw) return undefined;
  const expected = new Map<string, Set<string>>();
  for (const [dir, { name }] of workspaces) expected.set(name, new Set([`${name}@workspace:${dir}`]));
  for (const { direct } of workspaces.values()) {
    for (const [name, request] of Object.entries(direct)) {
      if (request.startsWith("workspace:")) expected.get(name)?.add(`${name}@${request}`);
    }
  }
  const records = new Map<string, string>();
  for (const [key, value] of raw) {
    if (!record(value) || value.get("linkType") !== "soft") continue;
    const locator = value.get("resolution");
    if (typeof locator !== "string" || records.has(locator)) return undefined;
    records.set(locator, key);
  }
  for (const [dir, { name, direct }] of workspaces) {
    const key = records.get(`${name}@workspace:${dir}`);
    if (!key) return undefined;
    const keys = key.split(/, */);
    const selectors = expected.get(name)!;
    const entry = raw.get(key);
    if (keys.length !== selectors.size || keys.some((selector) => !selectors.delete(selector))
      || !record(entry) || entry.get("version") !== "0.0.0-use.local"
      || (entry.has("languageName") && entry.get("languageName") !== "unknown")
      || [...entry.keys()].some((field) => !["version", "resolution", "dependencies", "languageName", "linkType"].includes(field))) return undefined;
    const deps = entry.has("dependencies") ? entry.get("dependencies") : new Map();
    if (!record(deps) || deps.size !== Object.keys(direct).length) return undefined;
    for (const [dep, request] of Object.entries(direct)) {
      if (deps.get(dep) !== (request.startsWith("workspace:") ? request : `npm:${request}`)) return undefined;
    }
    raw.delete(key);
  }
  return workspaceEntries(raw, workspaces);
}

const canonical = (value: unknown) => JSON.stringify(value, (_, item) => item instanceof Map ? sorted(item) : item);

/** Recognize Berry's platform groups without evaluating them on the planner's machine. */
function platformConditions(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 512) return false;
  let previous = -1;
  for (const group of value.split(" & ")) {
    const alternatives = group.startsWith("(") && group.endsWith(")") ? group.slice(1, -1).split(" | ") : [group];
    if ((alternatives.length > 1) !== group.startsWith("(")) return false;
    const seen = new Set<string>();
    let axis: string | undefined;
    for (const term of alternatives) {
      const match = /^!?(os|cpu|libc)=([a-z0-9][a-z0-9_-]*)$/.exec(term);
      if (!match || (axis && match[1] !== axis) || seen.has(match[2])) return false;
      axis = match[1];
      seen.add(match[2]);
    }
    const index = ["os", "cpu", "libc"].indexOf(axis!);
    if (index <= previous) return false;
    previous = index;
  }
  return true;
}

/** Yarn's automatic compat patch shadows a complete npm record. No user patches,
 * extra parameters, renamed sources or edits to the package's outgoing edges. */
function builtinPatch(key: string, value: RecordMap, raw: RecordMap): string[] | undefined {
  const name = selectorName(key);
  if (!["typescript", "resolve", "fsevents"].includes(name)) return undefined;
  const prefix = `${name}@patch:${name}@npm%3A`;
  const suffix = `#optional!builtin<compat/${name}>`;
  const sources: string[] = [];
  for (const selector of key.split(", ")) {
    if (!selector.startsWith(prefix) || !selector.endsWith(suffix)) return undefined;
    const request = selector.slice(prefix.length, -suffix.length);
    if (!isRegistryRequest(request)) return undefined;
    sources.push(`${name}@npm:${request}`);
  }
  const source = raw.get(sources.join(", "));
  const version = value.get("version");
  const resolution = value.get("resolution");
  const checksum = value.get("checksum");
  if (!record(source) || !source.has("checksum")
    || typeof version !== "string" || typeof resolution !== "string"
    || !/&hash=[a-f0-9]{6}$/.test(resolution)
    || resolution !== `${prefix}${version}${suffix}::version=${version}&hash=${resolution.slice(-6)}`
    || (checksum === undefined ? !value.has("conditions") : typeof checksum !== "string" || !/^[a-zA-Z0-9]+\/[a-f0-9]{128}$/.test(checksum))) return undefined;
  const manifest = (entry: RecordMap) => new Map([...entry].filter(([field]) => field !== "resolution" && field !== "checksum"));
  return isDeepStrictEqual(manifest(source), manifest(value)) ? sources : undefined;
}

/** Only workspace locks with npm records and their unchanged Berry 4 metadata.
 * Keep the ordinary graph validator, including its reachability and range checks.
 * Compare the complete connected npm component rather than guessing which virtual
 * peer instance or platform-specific copy is installed on a particular runner. */
function workspaceEntries(raw: RecordMap, workspaces: ReadonlyMap<string, { name: string; direct: Direct }>): Lock | undefined {
  const plain = new Map(raw);
  const fixed = new Set<string>();
  const peers = new Map<string, RecordMap>();
  const optional = new Set<string>();
  const conditional = new Set<string>();
  const patchesWithoutChecksum: string[] = [];
  for (const [key, value] of raw) {
    if (key === "__metadata") continue;
    if (!record(value)) return undefined;
    const name = selectorName(key);
    if (key.includes("@patch:")) {
      const sources = builtinPatch(key, value, raw);
      if (!sources) return undefined;
      // Yarn can omit the checksum on an optional platform patch (fsevents)
      // while retaining the checksum of the original npm archive.
      if (!value.has("checksum")) patchesWithoutChecksum.push(...sources);
      fixed.add(name);
      plain.delete(key);
      continue;
    }
    if (!value.has("conditions") && !value.has("peerDependencies") && !value.has("dependenciesMeta")) continue;
    fixed.add(name);
    const entry = new Map(value);
    const deps = dependencies(entry.get("dependencies"));
    if (!deps) return undefined;
    if (entry.has("conditions")) {
      if (!platformConditions(entry.get("conditions"))) return undefined;
      for (const selector of key.split(/, */)) conditional.add(selector);
      entry.delete("conditions");
    }
    if (entry.has("dependenciesMeta")) {
      const meta = entry.get("dependenciesMeta");
      if (!record(meta) || !meta.size) return undefined;
      for (const [dep, flags] of meta) {
        const target = deps.get(dep);
        if (!target || !record(flags) || flags.size !== 1 || flags.get("optional") !== true) return undefined;
        optional.add(target);
      }
      entry.delete("dependenciesMeta");
    }
    if (entry.has("peerDependencies")) {
      const requests = entry.get("peerDependencies");
      if (!record(requests) || !requests.size || requests.size > 32) return undefined;
      for (const [peer, request] of requests) {
        if (!NAME.test(peer) || peer === name || deps.has(peer) || typeof request !== "string" || !isRegistryRequest(request)) return undefined;
        fixed.add(peer);
        // Berry may add the corresponding optional types peer during normalization.
        fixed.add("@types/" + peer.replace(/^@/, "").replace("/", "__"));
      }
      for (const selector of key.split(/, */)) peers.set(selector, requests);
      entry.delete("peerDependencies");
    }
    plain.set(key, entry);
  }
  const lock = parseEntries(plain, {});
  if (!lock || !fixed.size) return lock;
  const metadata = raw.get("__metadata");
  if (!record(metadata) || metadata.get("version") !== 8 || [...optional].some((key) => !conditional.has(key))
    || patchesWithoutChecksum.some((key) => !optional.has(key))) return undefined;

  // Require a direct sibling at every use, including each workspace sharing a
  // descriptor. The ordinary graph walk checks the issuer's request in range.
  // Reuse that proof only for the same request, an exact match or a stable '*'.
  const providers = new Map<string, string>();
  const supplied = (edges: string[]) => {
    if (!peers.size) return true;
    const siblings = new Map(edges.map((edge) => [selectorName(edge), edge]));
    for (const edge of edges) {
      for (const [name, range] of peers.get(edge) ?? []) {
        const provider = siblings.get(name);
        const version = provider && lock.entries.get(provider)?.version;
        if (!provider || !version || !/^\d+\.\d+\.\d+$/.test(version) || conditional.has(provider) || peers.has(provider)
          || (providers.has(name) && providers.get(name) !== version)
          || (range !== "*" && range !== version && provider !== `${name}@npm:${range}`)) return false;
        providers.set(name, version);
      }
    }
    return true;
  };
  // Include parents and children. A change below a peer provider or a change
  // to the package bringing in an optional dependency both require a full run.
  const links = new Map<string, Set<string>>();
  const link = (name: string, other: string) => {
    if (!links.has(name)) links.set(name, new Set());
    links.get(name)!.add(other);
  };
  const visited = new Set<Entry>();
  for (const [selector, entry] of lock.entries) {
    if (visited.has(entry)) continue;
    visited.add(entry);
    if (!supplied(entry.edges)) return undefined;
    const name = selectorName(selector);
    for (const edge of entry.edges) {
      const child = selectorName(edge);
      link(name, child);
      link(child, name);
    }
  }
  for (const name of fixed) for (const neighbor of links.get(name) ?? []) fixed.add(neighbor);
  const roots: [string, string[]][] = [];
  for (const [dir, { name, direct }] of workspaces) {
    if (fixed.has(name)) return undefined;
    const edges = Object.entries(direct).filter(([, request]) => !request.startsWith("workspace:"))
      .map(([name, request]) => `${name}@npm:${request}`);
    if (!supplied(edges)) return undefined;
    roots.push([dir, edges.filter((edge) => fixed.has(selectorName(edge))).sort()]);
  }
  // A single npm resolution must group its requests. Separate records could
  // disagree about peer or platform data stripped from the ordinary graph.
  const records = sorted(raw).filter(([key]) => key !== "__metadata" && fixed.has(selectorName(key)));
  if (new Set(records.map(([, value]) => (value as RecordMap).get("resolution"))).size !== records.length) return undefined;
  lock.metadata = canonical([lock.metadata, roots, records]);
  return lock;
}

function parseEntries(raw: RecordMap, direct: Direct, projectName?: string): Lock | undefined {
  const metadata = raw.get("__metadata");
  const cacheKey = record(metadata) ? metadata.get("cacheKey") : undefined;
  // Known Berry formats only; a future serializer needs a separate review.
  if (!record(metadata) || ![4, 6, 8].includes(metadata.get("version") as number)
    || [...metadata.keys()].some((key) => key !== "version" && key !== "cacheKey")
    || (metadata.has("cacheKey") && !["string", "number"].includes(typeof metadata.get("cacheKey")))
    || (typeof cacheKey === "number" && (!Number.isSafeInteger(cacheKey) || cacheKey < 0))
    || (metadata.has("cacheKey") && !/^[a-zA-Z0-9]+$/.test(String(metadata.get("cacheKey"))))) return undefined;
  const entries = new Map<string, Entry>();
  let project: string | undefined;
  for (const [key, value] of raw) {
    if (key === "__metadata") continue;
    if (!record(value) || [...value.keys()].some((field) => !["version", "resolution", "checksum", "languageName", "linkType", "dependencies", "bin"].includes(field))) return undefined;
    const deps = dependencies(value.get("dependencies"));
    if (!deps) return undefined;
    if (key.endsWith("@workspace:.")) {
      if (project || !projectName || !NAME.test(projectName) || key !== `${projectName}@workspace:.`
        || value.get("resolution") !== key || value.get("version") !== "0.0.0-use.local" || value.get("linkType") !== "soft"
        || value.has("checksum") || value.has("bin")
        || (value.has("languageName") && !["node", "unknown"].includes(value.get("languageName") as string))
        || deps.size !== Object.keys(direct).length
        || Object.entries(direct).some(([name, request]) => deps.get(name) !== descriptor(name, request))) return undefined;
      project = JSON.stringify([key, value.get("languageName")]);
      continue;
    }
    const keys = selectors(key);
    const version = value.get("version");
    if (!keys || typeof version !== "string" || !isExactVersion(version) || value.get("languageName") !== "node" || value.get("linkType") !== "hard") return undefined;
    const name = keys[0]!.slice(0, keys[0]!.indexOf("@", keys[0]!.startsWith("@") ? 1 : 0));
    if (value.get("resolution") !== `${name}@npm:${version}`) return undefined;
    const checksum = value.get("checksum");
    if (checksum !== undefined && (typeof checksum !== "string" || !/^(?:[a-zA-Z0-9]+\/)?[a-f0-9]{128}$/.test(checksum))) return undefined;
    const bin = value.get("bin");
    if (bin !== undefined && (!record(bin) || [...bin.values()].some((path) => typeof path !== "string"))) return undefined;
    const entry: Entry = { version, bins: binNames(name, bin ? Object.fromEntries(bin as RecordMap) : undefined), edges: [...deps.values()], fingerprint: JSON.stringify([version, value.get("resolution"), checksum ?? null, sorted(deps), bin ? sorted(bin as RecordMap) : null]) };
    for (const selector of keys) {
      if (entries.has(selector) || entries.size >= 100_000) return undefined;
      entries.set(selector, entry);
    }
  }
  if ([...entries.values()].some((entry) => entry.edges.some((edge) => !entries.has(edge)))) return undefined;
  return { entries, metadata: JSON.stringify(sorted(metadata)), project };
}

function reachable(lock: Lock, direct: Direct): Set<Entry> | undefined {
  const queue: Entry[] = [];
  for (const [name, request] of Object.entries(direct)) {
    const key = descriptor(name, request);
    const entry = key ? lock.entries.get(key) : undefined;
    if (!entry) return undefined;
    queue.push(entry);
  }
  const seen = new Set<Entry>();
  while (queue.length) {
    const entry = queue.pop()!;
    if (seen.has(entry)) continue;
    seen.add(entry);
    for (const key of entry.edges) queue.push(lock.entries.get(key)!);
  }
  return seen;
}

/** As yarnMovedPackages (#564). Berry records executables, but an entry without `bin` may still install one,
 * so its executables are then unknown. Undefined when only some of a package's entries list theirs. */
export function berryMovedPackages(oldContent: string | undefined, newContent: string | undefined, beforeDirect: Direct, afterDirect: Direct, beforeName?: string, afterName?: string): MovedPackages | undefined {
  const before = parse(oldContent, beforeDirect, beforeName);
  const after = parse(newContent, afterDirect, afterName);
  if (!before || !after) return undefined;
  const locks = [before.entries, after.entries];
  const names = movedNames([...new Set(locks.flatMap((entries) => [...entries.keys()]))],
    (key) => before.entries.get(key)?.fingerprint !== after.entries.get(key)?.fingerprint,
    (key) => locks.flatMap((entries) => entries.get(key)?.edges ?? []), [...Object.keys(beforeDirect), ...Object.keys(afterDirect)]);
  const found = new Map<string, Entry[]>(names.map((name) => [name, []]));
  for (const entries of locks) for (const [key, entry] of entries) found.get(selectorName(key))?.push(entry);
  const result: MovedPackages = {};
  for (const [name, entries] of found) {
    const listed = entries.filter((entry) => entry.bins.length > 0);
    if (listed.length > 0 && listed.length < entries.length) return undefined;
    result[name] = listed.length > 0 ? { bins: [...new Set(listed.flatMap((entry) => entry.bins))].sort() }
      : { bins: null, versions: [...new Set(entries.map((entry) => entry.version))] };
  }
  return result;
}

/** Possible affected roots, or undefined to retain full validation. Call only after linker proof. */
export function berryLockAffectedDependencies(oldContent: string | undefined, newContent: string | undefined, beforeDirect: Direct, afterDirect: Direct, beforeName?: string, afterName?: string): string[] | undefined {
  const before = parse(oldContent, beforeDirect, beforeName);
  const after = parse(newContent, afterDirect, afterName);
  if (!before || !after || before.metadata !== after.metadata || before.project !== after.project) return undefined;
  const oldReachable = reachable(before, beforeDirect);
  const newReachable = reachable(after, afterDirect);
  if (!oldReachable || !newReachable) return undefined;
  const changed = [...new Set([...before.entries.keys(), ...after.entries.keys()])].filter((key) => before.entries.get(key)?.fingerprint !== after.entries.get(key)?.fingerprint);
  if (changed.some((key) => !oldReachable.has(before.entries.get(key)!) && !newReachable.has(after.entries.get(key)!))) return undefined;
  return changed.length ? [...new Set([...Object.keys(beforeDirect), ...Object.keys(afterDirect)])].sort() : [];
}
