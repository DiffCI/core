import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { contribution, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Blood packages (https://github.com/anomalyco/blood): `package.blood`, `workspace.blood` and `blood test <dir>/`.
 *
 * Static reading only; `blood` is never run. The selection unit is a package. Blood has no import
 * statements: any file of a package can name any other, and code reaches another package only through the
 * `deps` (and, for tests, `test_deps`) its manifest declares. So a change selects the tests of the package
 * that owns the file and of every package that depends on it.
 *
 * That holds only when the compiler refuses an undeclared reference (`UndeclaredDep`), which it does since
 * 0.0.26. The root manifest must pin such a version with `toolchain`; without it the full suite runs.
 *
 * Each package's manifest is its node in the graph: tests -> manifest -> production files, and manifest ->
 * the manifests of its `deps`. Manifests are configuration (git-diff.ts CONFIG_PATTERNS), so changing one is
 * a full run and the node never stands for a change of its own.
 */

const FIRST_ENFORCING_VERSION = [0, 0, 26] as const;

export type BloodValue =
  | { t: "string"; v: string }
  | { t: "list"; items: BloodValue[] }
  | { t: "record"; name: string; fields: Map<string, BloodValue> }
  /** An enum name such as `.Blood`, a number, `true` or `false`. */
  | { t: "word"; v: string };

/** The one value a `package.blood` or `workspace.blood` holds, or why it could not be read. */
export function parseBloodManifest(text: string): Extract<BloodValue, { t: "record" }> | string {
  const tokens: Array<{ kind: "string" | "word" | "punct"; text: string }> = [];
  const source = text.replace(/^\uFEFF/, "");
  const pattern = /\s+|\/\/[^\n]*|r(#*)"([\s\S]*?)"\1|"((?:[^"\\\n]|\\.)*)"|(\.?[A-Za-z_0-9][\w.]*)|([{}[\]:,-])/y;
  while (pattern.lastIndex < source.length) {
    const at = pattern.lastIndex;
    const match = pattern.exec(source);
    if (!match || source.startsWith('"""', at)) return `unsupported syntax at line ${source.slice(0, at).split("\n").length}`;
    if (match[2] !== undefined) tokens.push({ kind: "string", text: match[2] });
    else if (match[3] !== undefined) tokens.push({ kind: "string", text: match[3] });
    else if (match[4] !== undefined) tokens.push({ kind: "word", text: match[4] });
    else if (match[5] !== undefined) tokens.push({ kind: "punct", text: match[5] });
  }
  let i = 0;
  const is = (punct: string) => tokens[i]?.kind === "punct" && tokens[i]!.text === punct;
  function value(): BloodValue {
    const token = tokens[i++];
    if (!token) throw new SyntaxError("unexpected end of file");
    if (token.kind === "string") return { t: "string", v: token.text };
    if (token.kind === "word") {
      if (!is("{")) return { t: "word", v: token.text };
      i++;
      const fields = new Map<string, BloodValue>();
      while (!is("}")) {
        const key = tokens[i++];
        if (key?.kind !== "word" || !is(":")) throw new SyntaxError(`unsupported field in ${token.text}`);
        i++;
        if (fields.has(key.text)) throw new SyntaxError(`${key.text} is declared twice`);
        fields.set(key.text, value());
        if (is(",")) i++;
      }
      i++;
      return { t: "record", name: token.text.replace(/^\./, ""), fields };
    }
    if (token.text === "[") {
      const items: BloodValue[] = [];
      while (!is("]")) {
        items.push(value());
        if (is(",")) i++;
      }
      i++;
      return { t: "list", items };
    }
    throw new SyntaxError(`unsupported value at ${token.text}`);
  }
  try {
    const result = value();
    if (i !== tokens.length) return "more than one value";
    return result.t === "record" ? result : "not a Package or Workspace value";
  } catch (error) {
    if (error instanceof SyntaxError) return error.message;
    throw error;
  }
}

interface BloodDependency { name: string; path?: string; external: boolean }
interface BloodPackage {
  dir: string;
  manifest: string;
  name: string;
  /** Source root: the package directory unless `src` names a folder in it. */
  src: string;
  std: boolean;
  /** Declared `batches` decide which files are test code, so file names no longer do. */
  batches: boolean;
  unloaded: string[];
  deps: BloodDependency[];
  testDeps: BloodDependency[];
  production: string[];
  /** Files only a test load compiles, and production files with inline tests. */
  testCode: string[];
  tests: string[];
}

const join = (dir: string, path: string) => {
  const joined = posix.normalize(posix.join(dir || ".", path)).replace(/\/$/, "");
  return joined === "." ? "" : joined;
};
const within = (dir: string, file: string) => !dir || file === dir || file.startsWith(`${dir}/`);
const escapes = (path: string) => path === ".." || path.startsWith("../") || path.startsWith("/") || path.includes("\\") || path.includes(":");

/** Blood text used as a path or name: no escape or interpolation whose value differs from its spelling. */
function plain(value: BloodValue | undefined, what: string): string {
  if (value?.t !== "string" || /[\\$]/.test(value.v)) throw new SyntaxError(`${what} is not a plain string`);
  return value.v;
}

function list(record: Extract<BloodValue, { t: "record" }>, field: string): BloodValue[] {
  const value = record.fields.get(field);
  if (!value) return [];
  if (value.t !== "list") throw new SyntaxError(`${field} is not a list`);
  return value.items;
}

function dependencies(record: Extract<BloodValue, { t: "record" }>, field: string): BloodDependency[] {
  return list(record, field).map(item => {
    if (item.t !== "record" || item.name !== "Dep") throw new SyntaxError(`${field} holds something other than Dep`);
    const name = plain(item.fields.get("name"), `a name in ${field}`);
    const source = item.fields.get("source");
    if (!source) return { name, external: false };
    const kind = source.t === "record" ? source.name : source.t === "word" ? source.v.replace(/^\./, "") : "";
    if (kind === "Blood" || kind === "Git") return { name, external: true };
    if (kind === "Path" && source.t === "record") return { name, external: false, path: plain(source.fields.get("path"), `the path of ${name}`) };
    throw new SyntaxError(`${name} has an unsupported source`);
  });
}

function readPackage(dir: string, manifest: string, text: string): BloodPackage {
  const parsed = parseBloodManifest(text);
  if (typeof parsed === "string") throw new SyntaxError(parsed);
  if (parsed.name !== "Package") throw new SyntaxError("not a Package value");
  const name = plain(parsed.fields.get("name"), "name");
  const src = parsed.fields.has("src") ? join(dir, plain(parsed.fields.get("src"), "src")) : dir;
  if (escapes(src) || !within(dir, src)) throw new SyntaxError("src leaves the package");
  const trust = parsed.fields.get("trust");
  return {
    dir, manifest, name, src,
    std: name === "std" || (trust?.t === "word" && /(?:^|\.)Std$/.test(trust.v)),
    batches: list(parsed, "batches").length > 0,
    unloaded: list(parsed, "unloaded").map(item => plain(item, "unloaded")),
    deps: dependencies(parsed, "deps"), testDeps: dependencies(parsed, "test_deps"),
    production: [], testCode: [], tests: [],
  };
}

/** A manifest pathspec: a file, a directory, or a glob whose `*` crosses folders. */
function pathspec(spec: string): (path: string) => boolean {
  const clean = spec.replace(/^(?:\.?\/)+/, "");
  if (!clean.includes("*")) { const base = clean.replace(/\/$/, ""); return path => within(base, path); }
  const source = clean.split(/((?<=^|\/)\*\*\/|\*+)/).map(part => part === "**/" ? "(?:.*/)?" : /^\*+$/.test(part) ? ".*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("");
  const regex = new RegExp(`^${source}$`, "s");
  return path => regex.test(path);
}

/** `.blood`, or the compiler's alias for it, U+1FA78 (`source_ext.blood`). Manifests are always `.blood`. */
export function isBloodSourcePath(path: string): boolean {
  return /\.(?:blood|\u{1FA78})$/u.test(path);
}

/** `is_test_file_path` in the compiler: files an ordinary build never compiles. */
export function isBloodTestPath(path: string): boolean {
  return /(?:_tests?|_spec|(?:^|\/)tests)\.(?:blood|\u{1FA78})$/u.test(path) || /(?:^|\/)tests\//.test(path);
}

/** Whether a file declares a `test "..."` or a property test, `prop "..."`. Text inside a string can match too, which only selects more. */
export function declaresBloodTest(text: string): boolean {
  return /(?<![\w.])(?:test|prop)\s+(?:r#*)?"/.test(text.replace(/^[ \t]*\/\/[^\n]*$/gm, ""));
}

/** `toolchain: "X.Y.Z"`, when it refuses undeclared package references. */
function enforcesDependencies(pin: string | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(pin ?? "");
  if (!match) return false;
  for (const [index, minimum] of FIRST_ENFORCING_VERSION.entries()) {
    const part = Number(match[index + 1]);
    if (part !== minimum) return part > minimum;
  }
  return true;
}

const OTHER_LANGUAGE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|go|py|rs|java|kt|cs|zig)$/;
const isManifest = (file: string) => posix.basename(file) === "package.blood";
const directoryOf = (file: string) => { const dir = posix.dirname(file); return dir === "." ? "" : dir; };
const hidden = (file: string) => file.split("/").some(segment => segment.startsWith("."));

export const bloodAdapter: RepositoryAdapter = {
  id: "blood", version: "1", kind: "language",
  detect: ({ files }) => files.some(file => (isManifest(file) || file === "workspace.blood") && !hidden(file)),
  analyze(context): AdapterContribution {
    const result = contribution(this);
    // Blood never loads a path with a hidden segment (`.blood/pkgs` holds fetched packages).
    const files = context.files.filter(file => !hidden(file));
    const read = (file: string) => readFileSync(`${context.repoPath}/${file}`, "utf8");
    const packageDirs = files.filter(isManifest).map(directoryOf).sort();
    const hasWorkspace = files.includes("workspace.blood");
    if (!hasWorkspace && !packageDirs.includes("")) {
      const roots = packageDirs.filter(dir => !packageDirs.some(other => other !== dir && within(other, dir)));
      const reason = "Blood packages without a root workspace.blood or package.blood are not modelled; a change that reaches one requires full validation";
      return { ...result, confinedOnly: true, directoryBlockers: roots.map(directory => ({ directory, reason })) };
    }
    const block = (reason: string) => { result.blockers.push(reason); return result; };

    // The root manifest: the compiler version and the member packages.
    const rootFile = hasWorkspace ? "workspace.blood" : "package.blood";
    // With a workspace.blood, a root package.blood only names a program unless the members list ".".
    const members = new Set<string>(hasWorkspace ? [] : [""]);
    // A nested workspace ends the package around it. A wildcard member still names the packages inside it.
    const nestedWorkspaces = files.filter(file => file.endsWith("/workspace.blood"))
      .filter(file => /^(?:\uFEFF)?(?:\s|\/\/[^\n]*\n)*\.?Workspace\s*\{/.test(read(file))).map(directoryOf);
    let pin: string | undefined;
    try {
      const root = parseBloodManifest(read(rootFile));
      if (typeof root === "string") throw new SyntaxError(root);
      if (root.name !== (hasWorkspace ? "Workspace" : "Package")) throw new SyntaxError(`not a ${hasWorkspace ? "Workspace" : "Package"} value`);
      if (root.fields.has("toolchain")) pin = plain(root.fields.get("toolchain"), "toolchain");
      for (const item of hasWorkspace ? list(root, "members") : []) {
        const member = plain(item, "a workspace member");
        const wildcard = /^(?:(.*)\/)?(\*\*?)$/.exec(member);
        const parent = join("", wildcard ? wildcard[1] ?? "" : member);
        if (escapes(parent) || parent.includes("*")) throw new SyntaxError(`unsupported member ${member}`);
        // As the compiler expands them: `*` one level below the parent, `**` every level, never the parent itself.
        const matched = packageDirs.filter(dir => !wildcard ? dir === parent
          : dir !== parent && within(parent, dir) && (wildcard[2] === "**" || directoryOf(dir) === parent));
        if (!wildcard && !matched.length) throw new SyntaxError(`member ${member} has no package.blood`);
        for (const dir of matched) members.add(dir);
      }
    } catch (error) {
      if (error instanceof SyntaxError) return block(`Blood ${rootFile} could not be read: ${error.message}; full validation required`);
      throw error;
    }
    if (!enforcesDependencies(pin)) {
      return block(`Blood ${rootFile} must pin compiler ${FIRST_ENFORCING_VERSION.join(".")} or newer (found ${pin ?? "no toolchain"}), because older ones accept references to undeclared packages; full validation required`);
    }

    const packages: BloodPackage[] = [];
    for (const dir of [...members].sort()) {
      const manifest = dir ? `${dir}/package.blood` : "package.blood";
      try { packages.push(readPackage(dir, manifest, read(manifest))); }
      catch (error) {
        if (error instanceof SyntaxError) return block(`Blood ${manifest} could not be read: ${error.message}; full validation required`);
        throw error;
      }
    }
    const byName = new Map<string, BloodPackage>();
    for (const pkg of packages) {
      if (byName.has(pkg.name)) return block(`Blood package name ${pkg.name} is declared by ${byName.get(pkg.name)!.manifest} and ${pkg.manifest}; full validation required`);
      byName.set(pkg.name, pkg);
    }
    const byDir = new Map(packages.map(pkg => [pkg.dir, pkg]));
    const reason = "Blood package outside the root workspace is not modelled; a change that reaches it requires full validation";
    // Not a directory that holds a member, like the root: it would block the member too. Its own files are
    // no package's sources, so a change to one is a full run without this (impact.ts).
    const outside = [...new Set([...packageDirs, ...nestedWorkspaces])].filter(dir => !packages.some(pkg => within(dir, pkg.dir))).sort();
    if (outside.length) result.directoryBlockers = outside.map(directory => ({ directory, reason }));
    if (files.some(file => OTHER_LANGUAGE.test(file))) result.blockers.push("Mixed Blood/language repositories require explicit cross-language dependencies; full validation required");

    // A file belongs to the nearest package directory above it, and is compiled when it is under `src`.
    const boundaries = new Set([...packageDirs, ...nestedWorkspaces]);
    const sources = new Map<string, BloodPackage>();
    const texts = new Map<string, string>();
    const specs = new Map(packages.map(pkg => [pkg, pkg.unloaded.map(pathspec)]));
    for (const file of files) {
      if (!isBloodSourcePath(file) || isManifest(file) || file === "workspace.blood") continue;
      let dir = directoryOf(file);
      while (dir && !boundaries.has(dir)) dir = directoryOf(dir);
      const pkg = byDir.get(dir);
      if (!pkg || !within(pkg.src, file) || specs.get(pkg)!.some(matches => matches(file))) continue;
      const text = read(file);
      sources.set(file, pkg);
      texts.set(file, text);
      const testPath = isBloodTestPath(pkg.src ? file.slice(pkg.src.length + 1) : file);
      const declares = declaresBloodTest(text);
      if (!testPath || pkg.batches) pkg.production.push(file);
      if (testPath || declares) pkg.testCode.push(file);
      if (declares) pkg.tests.push(file);
    }

    const edges = new Set<string>();
    const edge = (from: string, to: string) => {
      const key = `${from}|${to}`;
      if (from === to || edges.has(key)) return;
      edges.add(key);
      result.edges.push({ from, to, kind: "import" });
    };
    const resolve = (pkg: BloodPackage, dependency: BloodDependency): BloodPackage | undefined => {
      const local = dependency.path !== undefined ? byDir.get(join(pkg.dir, dependency.path)) : byName.get(dependency.name);
      // A fetched dependency is pinned by package.lock; a member of the same name is followed as well.
      if (!local && !dependency.external) result.blockers.push(`Blood ${pkg.manifest}: dependency ${dependency.name} names no package in the workspace; full validation required`);
      return local;
    };
    const std = packages.filter(pkg => pkg.std);
    for (const pkg of packages) {
      result.sourcePaths.push(pkg.manifest);
      for (const file of pkg.production) edge(pkg.manifest, file);
      for (const target of [...pkg.deps.map(dependency => resolve(pkg, dependency)), ...pkg.std ? [] : std]) if (target) edge(pkg.manifest, target.manifest);
      // Test files share the package's names, and `blood test <dir>/` runs them together: a ring of edges
      // makes a change to any of them (a helper too) reach all of its tests.
      pkg.testCode.forEach((file, index) => edge(file, pkg.testCode[(index + 1) % pkg.testCode.length]!));
      const testDeps = pkg.testDeps.map(dependency => resolve(pkg, dependency));
      const first = pkg.testCode[0];
      if (!first) continue;
      edge(first, pkg.manifest);
      for (const target of testDeps) if (target) edge(first, target.manifest);
    }

    // A program or test can also read a source file as data. Follow the paths it names in a string.
    const directories = new Map<string, Set<BloodPackage>>();
    for (const [file, pkg] of sources) {
      for (let dir = directoryOf(file); dir.includes("/"); dir = directoryOf(dir)) {
        if (!directories.has(dir)) directories.set(dir, new Set());
        directories.get(dir)!.add(pkg);
      }
    }
    const production = new Set(packages.flatMap(pkg => pkg.production));
    for (const [file, pkg] of sources) {
      const from = production.has(file) ? pkg.manifest : file;
      for (const [, literal] of texts.get(file)!.matchAll(/"([\w./-]*(?:\/|\.blood|\.\u{1FA78})[\w./-]*)"/gu)) {
        for (const base of new Set(["", pkg.dir, directoryOf(file)])) {
          const named = join(base, literal!);
          if (sources.has(named)) edge(from, named);
          else for (const target of directories.get(named) ?? []) if (target !== pkg) edge(from, target.manifest);
        }
      }
    }

    result.sourcePaths.push(...sources.keys());
    result.sourcePaths.sort();
    result.bloodTestTargets = {};
    for (const pkg of packages) {
      for (const file of pkg.tests) {
        result.testFiles.push(file);
        result.testPackages[file] = pkg.dir || ".";
        result.bloodTestTargets[file] = pkg.dir;
      }
    }
    result.testFiles.sort();
    if (!sources.size) result.blockers.push("Blood analysis found no sources in the workspace's packages; full validation required");
    result.blockers = [...new Set(result.blockers)];
    return result;
  },
};
