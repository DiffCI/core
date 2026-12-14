// SPDX-License-Identifier: MIT
/**
 * Cargo.lock closure diff (#445, Storytold). A root Cargo.toml or Cargo.lock change used to run the
 * full suite. Cargo.lock records every resolved package (name, version, source, checksum) and its
 * resolved dependencies, so the packages a local crate builds against are its transitive closure there.
 * A local crate (no `source`: a workspace member or another path package) whose closure is identical
 * before and after builds against the same code; one whose closure differs is changed. ImpactAnalyzer
 * treats each changed crate's manifest as changed, which selects it and its dependents.
 *
 * Not modelled, so any change to them keeps the full suite: everything in Cargo.lock outside its
 * `[[package]]` entries (the format version, `[metadata]`, `[[patch.unused]]`), and a dependency entry
 * that names no single package. Features are not in Cargo.lock; cargoManifestPinsOnly() makes sure
 * they did not change.
 */

interface LockPackage { name: string; version: string; source?: string; checksum?: string; dependencies: string[] }

function unquote(value: string | undefined): string | undefined {
  const match = value === undefined ? undefined : /^"((?:[^"\\]|\\.)*)"$/.exec(value.trim());
  return match?.[1];
}

/** The `[[package]]` entries and the rest of the file, or undefined for anything this reader does not
 * understand (a package table without a name or version, an unknown key form). */
export function parseCargoLock(text: string | undefined): { packages: LockPackage[]; rest: string } | undefined {
  if (text === undefined) return undefined;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const packages: LockPackage[] = [];
  const rest: string[] = [];
  let current: LockPackage | undefined;
  let fields: Record<string, string> | undefined;
  const finish = () => {
    if (!fields) return true;
    const name = unquote(fields.name), version = unquote(fields.version);
    if (!name || !version) return false;
    current = { name, version, dependencies: current?.dependencies ?? [] };
    const source = unquote(fields.source), checksum = unquote(fields.checksum);
    if (fields.source !== undefined && source === undefined) return false;
    if (source !== undefined) current.source = source;
    if (checksum !== undefined) current.checksum = checksum;
    packages.push(current);
    current = undefined;
    fields = undefined;
    return true;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      if (!finish()) return undefined;
      if (trimmed === "[[package]]") { fields = {}; current = { name: "", version: "", dependencies: [] }; continue; }
      rest.push(trimmed);
      continue;
    }
    if (!fields) { if (trimmed && !trimmed.startsWith("#")) rest.push(trimmed); continue; }
    if (!trimmed || trimmed.startsWith("#")) continue;
    const key = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (!key) return undefined;
    if (key[1] === "dependencies") {
      let value = key[2]!;
      while (!value.includes("]") && i + 1 < lines.length) value += lines[++i]!;
      const list = /^\[(.*)\]\s*$/s.exec(value.trim());
      if (!list) return undefined;
      for (const item of list[1]!.split(",").map(part => part.trim()).filter(Boolean)) {
        const dependency = unquote(item);
        if (dependency === undefined) return undefined;
        current!.dependencies.push(dependency);
      }
      continue;
    }
    fields[key[1]!] = key[2]!;
  }
  if (!finish()) return undefined;
  return { packages, rest: rest.join("\n") };
}

const packageKey = (pkg: LockPackage) => `${pkg.name} ${pkg.version}`;

/** Each local package's closure signature, keyed `name version`; undefined when a dependency entry
 * resolves to no package or to more than one, or two local packages share a name and version. */
function localClosures(packages: LockPackage[]): Map<string, string> | undefined {
  const byName = new Map<string, LockPackage[]>();
  for (const pkg of packages) (byName.get(pkg.name) ?? byName.set(pkg.name, []).get(pkg.name)!).push(pkg);
  // `name`, `name version` or `name version (source)`, as Cargo writes them.
  const resolveEntry = (entry: string): LockPackage | undefined => {
    const match = /^(\S+)(?: (\S+))?(?: \((.+)\))?$/.exec(entry);
    if (!match) return undefined;
    const candidates = (byName.get(match[1]!) ?? []).filter(pkg => (match[2] === undefined || pkg.version === match[2]) && (match[3] === undefined || pkg.source === match[3]));
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  const edges = new Map<LockPackage, LockPackage[]>();
  for (const pkg of packages) {
    const resolved: LockPackage[] = [];
    for (const entry of pkg.dependencies) {
      const dependency = resolveEntry(entry);
      if (!dependency) return undefined;
      resolved.push(dependency);
    }
    edges.set(pkg, resolved);
  }
  const closures = new Map<string, string>();
  for (const pkg of packages.filter(candidate => candidate.source === undefined)) {
    if (closures.has(packageKey(pkg))) return undefined;
    const seen = new Set<LockPackage>([pkg]);
    const stack = [...edges.get(pkg)!];
    while (stack.length) {
      const next = stack.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...edges.get(next)!);
    }
    seen.delete(pkg);
    // A local dependency's own files are modelled by the graph, so it counts by identity; its own
    // closure is part of this one through the walk.
    closures.set(packageKey(pkg), [...seen].map(dep => `${dep.name} ${dep.version} ${dep.source ?? "local"} ${dep.checksum ?? ""}`).sort().join("\n"));
  }
  return closures;
}

/** The local packages (`name version`) whose resolved closure differs between two Cargo.lock contents,
 * including ones added or removed; undefined when the change is not modelled (see the file comment). */
export function cargoLockChangedPackages(base: string | undefined, head: string | undefined): string[] | undefined {
  const before = parseCargoLock(base), after = parseCargoLock(head);
  if (!before || !after || before.rest !== after.rest) return undefined;
  const a = localClosures(before.packages), b = localClosures(after.packages);
  if (!a || !b) return undefined;
  return [...new Set([...a.keys(), ...b.keys()])].filter(key => a.get(key) !== b.get(key)).sort();
}

/** Dependency tables of a root manifest whose entries only choose which package Cargo resolves. */
const PIN_SECTION = /^(?:workspace\.dependencies|patch\.[^.]+)(?:\.[^.]+)?$/;

/** A root Cargo.toml edit limited to dependency pins (`rev`, `tag`, `branch`, `version` values and
 * bare version strings) in `[workspace.dependencies]` and `[patch.*]`, plus comments. Cargo.lock then
 * records the whole effect (the resolved source, version and checksum), so cargoLockChangedPackages()
 * covers it. Features, paths, git URLs, added or removed entries and every other table keep the full
 * suite (Storytold: craft-libs rev bumps, 13 of VectorCraft's Cargo changes in four days). */
export function cargoManifestPinsOnly(base: string | undefined, head: string | undefined): boolean {
  if (base === undefined || head === undefined) return false;
  const normalized = (text: string) => {
    const out: string[] = [];
    let section = "";
    for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
      const line = raw.replace(/(^|\s)#[^"]*$/, "").trim();
      if (!line) continue;
      const header = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(line);
      if (header) { section = header[1]!.replace(/\s+/g, "").replace(/"/g, ""); out.push(`[${section}]`); continue; }
      if (!PIN_SECTION.test(section)) { out.push(line); continue; }
      out.push(line
        .replace(/\b(rev|tag|branch|version)\s*=\s*"[^"]*"/g, "$1=*")
        .replace(/^([A-Za-z0-9_-]+|"[^"]+")\s*=\s*"[^"]*"$/, "$1=*")
        .replace(/\s+/g, " "));
    }
    return out.join("\n");
  };
  return normalized(base) === normalized(head);
}
