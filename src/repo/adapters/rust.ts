import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, posix, relative, resolve } from "node:path";
import { contribution, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

export interface CargoTarget {
  name: string;
  kind: string[];
  src_path: string;
  test: boolean;
  doctest: boolean;
  "required-features"?: string[];
}

export interface CargoPackage {
  id: string;
  name: string;
  version?: string;
  manifest_path: string;
  targets: CargoTarget[];
  source?: string | null;
  dependencies?: Array<{ name: string; features: string[]; uses_default_features: boolean }>;
  features?: Record<string, string[]>;
}

export interface CargoMetadata {
  packages: CargoPackage[];
  workspace_members: string[];
  /** The members plain `cargo test` at the root builds and tests (root package or `default-members`). */
  workspace_default_members?: string[];
  workspace_root: string;
  resolve?: { nodes: Array<{ id: string; dependencies: string[] }> } | null;
}

/** Cargo's own feature resolution (`cargo tree`, format `{p}|{f}`) for the full invocation and for
 * sets of tested crates. Cargo decides features, including resolver 2 and host/target splits. */
export interface CargoFeatureEvidence {
  workspace: string;
  units: Array<{ crates: string[]; tree: string }>;
}

/** Runs Cargo for each set of crates; undefined when any run fails. */
export type CargoFeatureResolver = (units: string[][]) => CargoFeatureEvidence | undefined;

/** Packages whose features change when a tested crate runs without the rest of the full invocation,
 * and the sets of tested crates (each crate alone, and each crate with its dependents) that give a
 * package exactly the full invocation's features. */
export interface RustFeatureCoverage {
  deficits: Record<string, string[]>;
  units: Array<{ crates: string[]; covers: string[] }>;
}

export const CARGO_TREE_ARGS = ["tree", "--offline", "--locked", "--prefix", "none", "-e", "normal,build,dev", "-f", "{p}|{f}"];

/** Package (`name vX.Y.Z`) to the distinct feature sets Cargo resolved for it; undefined when the
 * output is not a feature tree. A package built for both host and target can have two sets. */
export function parseCargoFeatureTree(output: string): Map<string, Set<string>> | undefined {
  const packages = new Map<string, Set<string>>();
  for (const line of output.split(/\r?\n/)) {
    const separator = line.indexOf("|");
    if (separator < 0) continue;
    const name = /^(\S+) (v\S+)/.exec(line.slice(0, separator));
    if (!name) return undefined;
    const features = line.slice(separator + 1).replace(/\s*\(\*\)\s*$/, "").trim();
    if (!/^[A-Za-z0-9_+.:/,-]*$/.test(features)) return undefined;
    const key = `${name[1]} ${name[2]}`;
    let sets = packages.get(key);
    if (!sets) packages.set(key, sets = new Set());
    sets.add(features.split(",").filter(Boolean).sort().join(","));
  }
  return packages.size ? packages : undefined;
}

/** Whether any declaration can make a package's features depend on which crates are selected. With
 * no feature requests, no disabled defaults and no forwarding, every package always gets its default
 * features, whatever subset of the workspace Cargo builds. */
export function cargoFeaturesVary(metadata: CargoMetadata): boolean {
  return metadata.packages.some(pkg => pkg.dependencies?.some(dep => dep.features.length || !dep.uses_default_features)
    || Object.values(pkg.features ?? {}).some(features => features.some(feature => feature.includes("/"))));
}

/** Feature resolution is monotonic in the crates Cargo is asked to build: a selected set gives every
 * package at least the features of any subset and at most those of the full invocation. A package
 * therefore keeps exactly the full invocation's features (per host/target build, since the sets
 * compared are the same) whenever one unit inside the selection already resolves it that way. */
export function rustFeatureCoverage(evidence: CargoFeatureEvidence, members: readonly string[]): RustFeatureCoverage | undefined {
  const full = parseCargoFeatureTree(evidence.workspace);
  if (!full) return undefined;
  const trees = evidence.units.map(unit => ({ crates: [...unit.crates].sort(), tree: parseCargoFeatureTree(unit.tree) }));
  if (trees.some(unit => !unit.tree)) return undefined;
  const same = (sets: Set<string>, key: string) => {
    const expected = full.get(key);
    return expected !== undefined && expected.size === sets.size && [...sets].every(set => expected.has(set));
  };
  const deficits: Record<string, string[]> = {};
  for (const member of members) {
    const alone = trees.find(unit => unit.crates.length === 1 && unit.crates[0] === member);
    if (!alone) return undefined;
    const missing = [...alone.tree!].filter(([key, sets]) => !same(sets, key)).map(([key]) => key).sort();
    if (missing.length) deficits[member] = missing;
  }
  const needed = new Set(Object.values(deficits).flat());
  const units = trees.map(unit => ({ crates: unit.crates, covers: [...unit.tree!].filter(([key, sets]) => needed.has(key) && same(sets, key)).map(([key]) => key).sort() }))
    .filter(unit => unit.covers.length);
  return { deficits, units };
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

/** Metadata is external input: incomplete output is not an empty successful graph. */
export function parseCargoMetadata(output: string): CargoMetadata {
  const value: unknown = JSON.parse(output);
  if (!object(value) || !Array.isArray(value.packages) || !strings(value.workspace_members)
    || !value.workspace_members.length || typeof value.workspace_root !== "string" || !isAbsolute(value.workspace_root)) {
    throw new Error("Invalid Cargo workspace metadata");
  }
  for (const pkg of value.packages) {
    if (!object(pkg) || typeof pkg.id !== "string" || !pkg.id || typeof pkg.name !== "string"
      || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(pkg.name) || typeof pkg.manifest_path !== "string"
      || !isAbsolute(pkg.manifest_path) || !Array.isArray(pkg.targets) || !pkg.targets.length
      || (pkg.source !== undefined && pkg.source !== null && typeof pkg.source !== "string")
      || (pkg.version !== undefined && typeof pkg.version !== "string")) {
      throw new Error("Invalid Cargo package metadata");
    }
    for (const target of pkg.targets) {
      if (!object(target) || typeof target.name !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(target.name)
        || !strings(target.kind) || !target.kind.length || typeof target.src_path !== "string"
        || !isAbsolute(target.src_path) || typeof target.test !== "boolean" || typeof target.doctest !== "boolean"
        || (target["required-features"] !== undefined && !strings(target["required-features"]))) {
        throw new Error("Invalid Cargo target metadata");
      }
    }
    if (!Array.isArray(pkg.dependencies) || pkg.dependencies.some(dependency => !object(dependency)
      || typeof dependency.name !== "string" || !strings(dependency.features) || typeof dependency.uses_default_features !== "boolean")) throw new Error("Invalid Cargo dependency features");
    if (!object(pkg.features) || Object.values(pkg.features).some(features => !strings(features))) throw new Error("Invalid Cargo features");
  }
  const ids = value.packages.map(pkg => (pkg as CargoPackage).id);
  if (new Set(ids).size !== ids.length || new Set(value.workspace_members).size !== value.workspace_members.length
    || value.workspace_members.some(id => !ids.includes(id))) throw new Error("Incomplete Cargo workspace membership");
  if (value.workspace_default_members !== undefined && (!strings(value.workspace_default_members)
    || value.workspace_default_members.some(id => !(value.workspace_members as string[]).includes(id)))) throw new Error("Invalid Cargo default members");
  return value as unknown as CargoMetadata;
}

function internalPath(root: string, path: string): string | undefined {
  const rel = relative(root, path).replace(/\\/g, "/");
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? undefined : rel;
}

/** Resolve a metadata or checkout path against a realpath'd workspace root. */
function resolvedPath(root: string, path: string): string | undefined {
  try {
    return internalPath(root, realpathSync(path));
  } catch { return undefined; }
}

/** Refuse symlink escapes as well as lexical escapes before using a metadata path. */
function repositoryPath(root: string, path: string, known: ReadonlySet<string>): string | undefined {
  const rel = resolvedPath(root, path);
  return rel && known.has(rel) ? rel : undefined;
}

/** A tracked file outside every Cargo package of a virtual workspace (#463): below a top-level
 * directory that is not hidden (`.github`, `.cargo`, `.config` configure CI and builds), not Rust or a
 * Cargo file, and not documentation (routed by its own rules) unless `documentation` is set.
 * `manifestDirectories` are the directories of every tracked Cargo.toml but the root one. */
export function outsideRustPackages(path: string, manifestDirectories: readonly string[], options: { documentation?: boolean } = {}): boolean {
  if (!path.includes("/") || path.startsWith(".") || /\.rs$/i.test(path) || /(?:^|\/)Cargo\.(?:toml|lock)$/.test(path)) return false;
  if (!options.documentation && (/\.(?:mdx?|adoc|asciidoc)$/i.test(path) || /^(?:docs|documentation)\//i.test(path))) return false;
  return !manifestDirectories.some(directory => path.startsWith(`${directory}/`));
}

function under(path: string, directory: string): boolean {
  return directory === "" || path.startsWith(`${directory}/`);
}

/** Cargo modules can live under names other adapters exclude. Never silently omit their contents
 * or follow a symlink that aliases another crate's inputs. Without `#[path]` (which falls back),
 * `mod` only loads files below a target root's directory, so only those trees are checked: a
 * symlink or unlisted file elsewhere in the repository cannot become crate source, and neither can a
 * linked non-Rust file inside them. */
function completeRustInventory(root: string, files: ReadonlySet<string>, trees: readonly string[]): boolean {
  const pending = [...new Set(trees)].filter((tree, _, all) => !all.some(other => other !== tree && under(tree, other)));
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        // A linked directory or Rust file can alias module source; a linked LICENSE or README cannot.
        if (path.endsWith(".rs")) return false;
        try { if (statSync(resolve(root, path)).isDirectory()) return false; } catch { /* dangling, not source */ }
        continue;
      }
      if (entry.isDirectory()) {
        // Version control, dependency trees and Cargo's own output never hold module source.
        if (![".git", "node_modules", "target"].includes(entry.name)) pending.push(path);
      } else if (entry.isFile() && path.endsWith(".rs") && !files.has(path)) return false;
    }
  }
  return true;
}

type RustToken = { value: string; literal?: string };

/** Tokens of a Rust file with comments dropped and string literals decoded where JSON can; undefined
 * for an unterminated comment or string. */
function rustTokens(source: string): RustToken[] | undefined {
  const tokens: RustToken[] = [];
  for (let i = 0; i < source.length;) {
    if (/\s/.test(source[i]!)) { i++; continue; }
    if (source.startsWith("//", i)) { const end = source.indexOf("\n", i); i = end < 0 ? source.length : end + 1; continue; }
    if (source.startsWith("/*", i)) {
      let depth = 1; i += 2;
      while (i < source.length && depth) {
        if (source.startsWith("/*", i)) { depth++; i += 2; }
        else if (source.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      if (depth) return undefined;
      continue;
    }
    // Byte and C raw strings (`br"\"`, `cr#"say "hi""#`) take no escapes either; read as a `b`/`c`
    // identifier and an ordinary string, a backslash or quote inside would hide the code after them.
    const raw = /^[bc]?r(#{0,255})"/.exec(source.slice(i));
    if (raw) {
      const start = i + raw[0].length, end = source.indexOf(`"${raw[1]}`, start);
      if (end < 0) return undefined;
      tokens.push({ value: "string", literal: source.slice(start, end) }); i = end + raw[1]!.length + 1; continue;
    }
    if (source[i] === '"') {
      const start = i++;
      while (i < source.length && source[i] !== '"') { if (source[i] === "\\") i++; i++; }
      if (i >= source.length) return undefined;
      i++;
      let literal: string | undefined;
      try { literal = JSON.parse(source.slice(start, i)) as string; } catch { /* non-JSON Rust escapes stay unknown */ }
      tokens.push({ value: "string", literal }); continue;
    }
    const character = /^'(?:\\.|[^'\\\n])'/.exec(source.slice(i));
    if (character) { i += character[0].length; continue; }
    const identifier = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
    if (identifier) { tokens.push({ value: identifier[0] }); i += identifier[0].length; continue; }
    tokens.push({ value: source[i++]! });
  }
  return tokens;
}

/** Index of the delimiter closing the one at `open`, or -1. */
function closingToken(tokens: readonly RustToken[], open: number): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const stack: string[] = [];
  for (let i = open; i < tokens.length; i++) {
    const value = tokens[i]!.value;
    if (pairs[value]) stack.push(pairs[value]!);
    else if (value === ")" || value === "]" || value === "}") {
      if (stack.pop() !== value) return -1;
      if (!stack.length) return i;
    }
    if (i === open && !stack.length) return -1;
  }
  return -1;
}

/** A path built inside OUT_DIR that cannot leave it: no `..` segment, backslash or control character. */
function outDirName(name: string): boolean {
  return !/[\0\r\n\\]/.test(name) && !name.split("/").includes("..");
}

/** `macro_rules!` definitions in a file: each rule's transcriber range and the metavariables its
 * matcher binds as `literal`, and whether `#[macro_export]` makes it expand in other crates. A
 * definition this cannot parse is left out, so includes inside it stay computed. */
function rustMacroRules(tokens: readonly RustToken[]): Array<{ name: string; exported: boolean; rules: Array<{ start: number; end: number; literals: Set<string> }> }> {
  const macros: ReturnType<typeof rustMacroRules> = [];
  for (let k = 0; k < tokens.length; k++) {
    if (tokens[k]!.value !== "macro_rules" || tokens[k + 1]?.value !== "!" || !/^[A-Za-z_]/.test(tokens[k + 2]?.value ?? "")) continue;
    const bodyEnd = closingToken(tokens, k + 3);
    if (bodyEnd < 0) continue;
    let exported = false;
    for (let j = k - 1; tokens[j]?.value === "]";) {
      let depth = 0, s = j;
      for (; s >= 0; s--) { depth += tokens[s]!.value === "]" ? 1 : tokens[s]!.value === "[" ? -1 : 0; if (!depth) break; }
      if (s < 1 || tokens[s - 1]!.value !== "#") break;
      if (tokens.slice(s, j).some(token => token.value === "macro_export")) exported = true;
      j = s - 2;
    }
    const rules: Array<{ start: number; end: number; literals: Set<string> }> = [];
    let valid = true;
    for (let p = k + 4; p < bodyEnd && valid;) {
      const matcherEnd = closingToken(tokens, p);
      if (matcherEnd < 0 || tokens[matcherEnd + 1]?.value !== "=" || tokens[matcherEnd + 2]?.value !== ">") { valid = false; break; }
      const transcriberEnd = closingToken(tokens, matcherEnd + 3);
      if (transcriberEnd < 0 || transcriberEnd > bodyEnd) { valid = false; break; }
      const literals = new Set<string>();
      for (let m = p; m < matcherEnd; m++) {
        if (tokens[m]!.value === "$" && tokens[m + 2]?.value === ":" && tokens[m + 3]?.value === "literal") literals.add(tokens[m + 1]!.value);
      }
      rules.push({ start: matcherEnd + 3, end: transcriberEnd, literals });
      p = transcriberEnd + 1;
      if (tokens[p]?.value === ";") p++;
    }
    if (valid) macros.push({ name: tokens[k + 2]!.value, exported, rules });
    k = bodyEnd;
  }
  return macros;
}

/** A small lexer, not a Rust parser: ignore comments/strings, but never guess
 * a computed include. Nested comments and raw strings must not hide an input.
 * `macroCalls` is false for a macro name some call passes anything but plain OUT_DIR-safe string
 * literals; `uses` holds every name a `use` mentions (a macro re-exported under another name). */
function rustInputs(source: string, options: { library?: boolean } = {}): { inputs: Array<{ path: string; code: boolean; module?: string[]; doctest?: boolean; outDir?: boolean; macro?: string }>; paths: string[]; compiles: boolean; navigates: boolean; documentation: boolean; docNames: string[]; docWalk: boolean; macroCalls: Record<string, boolean>; uses: string[];
  climbCalls: string[]; climbStores: string[]; anchorFunctions: string[]; functionCalls: Record<string, string[]>; declaresInputs: boolean; words: string[] } | undefined {
  const lexed = rustTokens(source);
  const tokens = lexed && options.library ? withoutTestItems(lexed) : lexed;
  if (!tokens) return undefined;
  const macros = rustMacroRules(tokens);
  const macroCalls: Record<string, boolean> = Object.create(null) as Record<string, boolean>;
  const uses = new Set<string>();
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (tokens[i + 1]!.value !== "!" || !/^[A-Za-z_]/.test(tokens[i]!.value) || tokens[i]!.value === "macro_rules" || !["(", "[", "{"].includes(tokens[i + 2]!.value)) continue;
    const end = closingToken(tokens, i + 2);
    const args = end < 0 ? [] : tokens.slice(i + 3, end);
    const safe = end >= 0 && args.every((token, index) => index % 2 ? token.value === "," : token.literal !== undefined && outDirName(token.literal));
    macroCalls[tokens[i]!.value] = (macroCalls[tokens[i]!.value] ?? true) && safe;
  }
  // Runtime file access is not a blocker by itself, matching the Go and Python adapters: a changed
  // non-Rust file is never a modelled source, so it keeps the full suite whoever reads it. What a
  // dependency edge cannot see is code that reaches another crate's modelled Rust inputs at run or
  // build time. Report literal paths (the caller checks which crates they reach) and Cargo/rustc
  // invocations; ordinary identifiers such as `fs`, `process`, `unsafe` or `metadata` are not inputs.
  const inputs: Array<{ path: string; code: boolean; module?: string[]; outDir?: boolean }> = [];
  // Inline `mod name { ... }` blocks open around each token, for `#[path]` (null: any other brace).
  const blocks: Array<string | null> = [];
  const paths: string[] = [];
  let compiles = false;
  const includeArguments = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.value === "mod" && tokens[i + 1]?.value === "target" && tokens[i + 2]?.value === ";") return undefined;
    if (tokens[i]!.value === "{") blocks.push(tokens[i - 2]?.value === "mod" && /^[A-Za-z_]/.test(tokens[i - 1]?.value ?? "") ? tokens[i - 1]!.value : null);
    if (tokens[i]!.value === "}") blocks.pop();
    if (tokens[i]!.value === "#") {
      let j = i + 1;
      if (tokens[j]?.value === "!") j++;
      if (tokens[j]?.value === "[") {
        let depth = 1;
        const paths: string[] = [];
        for (j++; j < tokens.length && depth; j++) {
          if (tokens[j]!.value === "[") depth++;
          if (tokens[j]!.value === "]") depth--;
          if (tokens[j]!.value === "path" && tokens[j + 1]?.value === "=") {
            // `#[path = "x.rs"]` or `#[cfg_attr(pred, path = "x.rs")]` with a plain literal.
            const literal = tokens[j + 2]?.literal;
            if (tokens[i + 1]?.value === "!" || !["[", ","].includes(tokens[j - 1]?.value ?? "") || literal === undefined
              || !["]", ",", ")"].includes(tokens[j + 3]?.value ?? "") || /[\0\r\n]/.test(literal)) return undefined;
            paths.push(literal);
            // Modelled as an input below, not as a path the code reads.
            includeArguments.add(j + 2);
          }
        }
        if (depth) return undefined;
        if (paths.length) {
          // Only on a file module (`mod name;`), after any other attributes and visibility: on an
          // inline module the path would move every module declared inside it.
          let k = j;
          for (;;) {
            if (tokens[k]?.value === "#" && tokens[k + 1]?.value === "[") {
              let nested = 1;
              for (k += 2; k < tokens.length && nested; k++) nested += tokens[k]!.value === "[" ? 1 : tokens[k]!.value === "]" ? -1 : 0;
            } else if (tokens[k]?.value === "pub" && tokens[k + 1]?.value === "(") {
              k = tokens.findIndex((token, index) => index > k && token.value === ")") + 1;
              if (!k) return undefined;
            } else if (tokens[k]?.value === "pub") k++;
            else break;
          }
          if (tokens[k]?.value !== "mod" || !/^[A-Za-z_]/.test(tokens[k + 1]?.value ?? "") || tokens[k + 2]?.value !== ";") return undefined;
          const module = blocks.filter((name): name is string => name !== null);
          if (blocks.length !== module.length) return undefined;
          for (const path of paths) inputs.push({ path, code: true, module });
        }
      }
    }
    if (tokens[i]!.value === "use") {
      // A renamed or re-exported include macro could be called under a name we cannot recognize.
      // A segment followed by `::` is a module path (`use crate::script::include::uri_forms;`), not the macro.
      for (let j = i + 1; j < tokens.length && tokens[j]!.value !== ";"; j++) {
        uses.add(tokens[j]!.value);
        if (["include", "include_str", "include_bytes"].includes(tokens[j]!.value)
          && !(tokens[j + 1]?.value === ":" && tokens[j + 2]?.value === ":")) return undefined;
      }
      continue;
    }
    if (tokens[i]!.value === "Command" && tokens[i + 1]?.value === ":" && tokens[i + 2]?.value === ":" && tokens[i + 3]?.value === "new"
      && tokens[i + 4]?.value === "(" && /^(?:cargo|rustc|rustdoc)(?:\.exe)?$|^cargo-/.test(tokens[i + 5]?.literal ?? "")) compiles = true;
    // `env!("CARGO")`, `env::var("RUSTC")` and similar name the toolchain a test is about to run.
    if (["CARGO", "RUSTC", "RUSTDOC", "RUSTC_WRAPPER"].includes(tokens[i]!.literal ?? "")) compiles = true;
    if (!["include", "include_str", "include_bytes"].includes(tokens[i]!.value) || tokens[i + 1]?.value !== "!") continue;
    const close = new Map([["(", ")"], ["[", "]"], ["{", "}"]]).get(tokens[i + 2]?.value ?? "");
    // `include!(concat!(env!("OUT_DIR"), "/generated.rs"))`: the package's own build-script output.
    // The caller accepts it only for a package with a build script (#414). Inside a `macro_rules!`
    // transcriber the name may also take `$name` metavariables bound as `literal`
    // (`bundled_font!("Inter-Regular.ttf")`, PhotoCraft): the caller then checks every call of the
    // macro passes OUT_DIR-safe string literals. An exported macro expands in its caller's crate,
    // whose OUT_DIR this crate's build script does not write.
    const generated = tokens.slice(i + 3, i + 12).map(token => token.literal === undefined ? token.value : `"${token.literal}"`);
    if (close && generated.join(" ") === 'concat ! ( env ! ( "OUT_DIR" ) ,') {
      const macro = macros.find(item => item.rules.some(rule => rule.start < i && i < rule.end));
      const rule = macro?.rules.find(item => item.start < i && i < item.end);
      if (macro?.exported) return undefined;
      let name = "";
      let tail = i + 12;
      for (;;) {
        const token = tokens[tail];
        if (token?.literal !== undefined) { name += token.literal; includeArguments.add(tail); tail++; }
        else if (token?.value === "$" && rule?.literals.has(tokens[tail + 1]?.value ?? "")) { name += "x"; tail += 2; }
        else return undefined;
        if (tokens[tail]?.value === ",") tail++;
        if (tokens[tail]?.value === ")") break;
      }
      tail++;
      if (tokens[tail]?.value === ",") tail++;
      if (tokens[tail]?.value !== close || !outDirName(name)) return undefined;
      const metavariables = tokens.slice(i + 12, tail).some(token => token.value === "$");
      inputs.push({ path: name, code: tokens[i]!.value === "include", outDir: true, ...(metavariables ? { macro: macro!.name } : {}) });
      includeArguments.add(i + 9);
      continue;
    }
    const literal = tokens[i + 3]?.literal;
    let end = i + 4;
    if (tokens[end]?.value === ",") end++;
    if (!close || literal === undefined || tokens[end]?.value !== close || /[\0\r\n\\]/.test(literal)) return undefined;
    inputs.push({ path: literal, code: tokens[i]!.value === "include" });
    includeArguments.add(i + 3);
  }
  const docNames: string[] = [];
  let docWalk = false;
  // Every string literal without whitespace: a file or directory name a path may be joined from
  // (`root.join("packaging").join("package.sh")`). Prose (any literal with a space) names nothing (#463).
  const words = new Set<string>();
  tokens.forEach((token, index) => {
    if (token.literal === undefined || includeArguments.has(index)) return;
    if (token.literal && token.literal.length <= 512 && !/\s/.test(token.literal)) words.add(token.literal);
    // `.`/`..`-only strings are climbs, judged by rustNavigation; any other path literal names its target.
    // A formatted path whose fixed start is only `..` segments (`"/../{}"`, `"{}/../{name}"`) is a climb
    // too: cut at the placeholder it would name the whole parent directory (every crate under `crates/`).
    const fixed = token.literal.replace(/\\/g, "/").split(/[{*?[]/)[0]!;
    const formattedClimb = /\{[^}]*\}/.test(token.literal) && /^\/*(?:\.\.?\/+)*\.\.?\/*$/.test(fixed.slice(0, fixed.lastIndexOf("/") + 1) || fixed);
    if (pathLike(token.literal) && !DOT_SEGMENTS.test(token.literal) && !formattedClimb) paths.push(token.literal);
    // A path a build script declares to Cargo (`cargo::rerun-if-changed=../shared`), relative to its crate.
    const declared = /^cargo::?rerun-if-changed=(.+)$/.exec(token.literal)?.[1];
    if (declared && !/[{}]/.test(declared)) paths.push(DOT_SEGMENTS.test(declared) ? `${declared.replace(/[\\/]$/, "")}/` : declared);
    // A test that checks README or docs content at run time (version-sync, link checks and the like):
    // a Markdown or AsciiDoc name or bare extension (`"md"` in an extension check), or a documentation directory
    // anywhere in the path (`../docs`, `concat!(env!("CARGO_MANIFEST_DIR"), "/../docs")`).
    // Only a path counts: the bare word `doc`, and an absolute file path under a virtual `/docs/` directory
    // (`/docs/first.vectorcraft` in a test), name no repository file. What it names is kept for the caller
    // to scope: a file name, or every documentation file (a bare extension or a directory).
    const text = token.literal.replace(/\\/g, "/");
    const docsAt = /(?:^|\/)(?:docs|documentation)(?:\/|$)/i.exec(text);
    const virtualFile = text.startsWith("/") && !/(?:^|\/)\.\.(?:\/|$)/.test(text) && /\.[A-Za-z0-9]+$/.test(text.slice(text.lastIndexOf("/") + 1)) && !/\.(?:mdx?|adoc|asciidoc)$/i.test(text);
    if (/^\.?(?:mdx?|adoc|asciidoc)$/i.test(text) && (text.startsWith(".") || text === text.toLowerCase())) docWalk = true;
    else if (/\.(?:mdx?|adoc|asciidoc)$/i.test(text)) docNames.push(text.replace(/^(?:\.{0,2}\/+)+/, "").replace(/^\/+/, ""));
    else if (docsAt && !virtualFile) {
      const tail = text.slice(docsAt.index + (text[docsAt.index] === "/" ? 1 : 0));
      if (/^[^/]+\/?$/.test(tail)) docWalk = true;
      else docNames.push(tail);
    }
  });
  const navigation = rustNavigation(tokens);
  paths.push(...navigation.named);
  const navigates = navigation.anchored;
  // Rust that declares its inputs to Cargo (a build script printing `cargo::rerun-if-changed=`).
  const declaresInputs = tokens.some(token => /^cargo::?rerun-if-changed=/.test(token.literal ?? ""));
  // Code that climbs out of its crate can walk to README or docs without naming them.
  return { inputs, paths, compiles, navigates, documentation: docNames.length > 0 || docWalk || navigates, docNames, docWalk, macroCalls, uses: [...uses],
    climbCalls: navigation.calls, climbStores: navigation.stores, anchorFunctions: navigation.anchorFunctions, functionCalls: navigation.functionCalls, declaresInputs, words: [...words] };
}

/** The tokens a build without `--test` compiles: items marked exactly `#[test]` or `#[cfg(test)]`
 * (attribute through the item's closing brace or semicolon) are removed. Undefined when an item's
 * extent is unclear; callers then treat the whole file as library code. */
function withoutTestItems(tokens: readonly RustToken[]): RustToken[] | undefined {
  const kept: RustToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const testAttribute = tokens[i]!.value === "#" && tokens[i + 1]?.value === "[" && tokens[i]!.literal === undefined
      && ((tokens[i + 2]?.value === "test" && tokens[i + 3]?.value === "]")
        || (tokens[i + 2]?.value === "cfg" && tokens[i + 3]?.value === "(" && tokens[i + 4]?.value === "test" && tokens[i + 5]?.value === ")" && tokens[i + 6]?.value === "]"));
    if (!testAttribute) { kept.push(tokens[i]!); continue; }
    // The item's end, outside parentheses and brackets: its first `;` or `{ ... }`, the `,` after a
    // field, argument or match arm, or just before the `}` closing the list it is the last entry of.
    // An end found too early (a comma in generics) leaves test code counted as library code.
    let j = i;
    let depth = 0;
    for (; j < tokens.length; j++) {
      const value = tokens[j]!.literal === undefined ? tokens[j]!.value : "";
      if (value === "(" || value === "[") depth++;
      else if (value === ")" || value === "]") { if (--depth < 0) { j--; break; } }
      else if (!depth && (value === ";" || value === ",")) break;
      else if (!depth && value === "{") { j = closingToken(tokens, j); if (j < 0) return undefined; break; }
      else if (!depth && value === "}") { if (j === i) return undefined; j--; break; }
    }
    if (j >= tokens.length) return undefined;
    i = j;
  }
  return kept;
}

/** A string of only `.` and `..` segments (`".."`, `"../.."`, `"./"`, and rooted `"/.."`). */
const DOT_SEGMENTS = /^[\\/]*\.\.?(?:[\\/]+\.\.?)*[\\/]*$/;

/** Index of the delimiter opening the one at `close`, or -1. */
function openingToken(tokens: readonly RustToken[], close: number): number {
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const stack: string[] = [];
  for (let i = close; i >= 0; i--) {
    const value = tokens[i]!.value;
    if (pairs[value]) stack.push(pairs[value]!);
    else if (value === "(" || value === "[" || value === "{") {
      if (stack.pop() !== value) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

/** Return types that carry a path. A helper returning a font database or a layout built from crate
 * files (Storytold crates/text `db() -> &'static FontDb`) does not hand out a path to climb. */
const PATH_RETURN_TYPES = new Set(["Path", "PathBuf", "OsStr", "OsString", "String", "str", "Cow", "AsRef"]);

/** A binding whose value mentions one of these holds an owned path, whose `.pop()` climbs. */
const OWNED_PATH_TOKENS = new Set(["PathBuf", "to_path_buf", "into_path_buf", "join", "canonicalize", "current_dir", "current_exe"]);

/** Standard-library types and modules whose associated functions are not the crate's own. */
const STD_PATH_TYPES = new Set(["Path", "PathBuf", "OsStr", "OsString", "String", "str", "Vec", "Box", "Rc", "Arc", "Cow", "Option", "Result",
  "Some", "Ok", "Err", "HashMap", "HashSet", "BTreeMap", "BTreeSet", "File", "OpenOptions", "fs", "env", "io", "path", "std", "Command", "Duration", "Instant"]);

/** Path functions whose relative argument is resolved from the current directory, the crate directory
 * under `cargo test`: a `..` passed to one climbs out of the crate. */
const CWD_PATH_CALLS = new Set(["new", "from", "read_dir", "read_to_string", "read", "canonicalize", "metadata", "symlink_metadata",
  "set_current_dir", "current_dir", "open", "create", "exists", "is_dir", "is_file", "copy", "rename", "remove_dir_all", "remove_file", "write", "walk_dir", "WalkDir"]);

/** Methods and macros that hand a path to nothing that could climb it. Any other call given a path from
 * the executable, unless this file defines it, may climb anywhere. */
const PLAIN_PATH_METHODS = new Set(["push", "push_back", "extend", "insert", "contains", "join", "starts_with", "ends_with", "strip_prefix", "eq", "ne", "cmp",
  "unwrap_or", "unwrap_or_else", "unwrap_or_default", "or", "or_else", "and", "and_then", "map", "map_or", "map_or_else", "is_some_and", "is_ok_and", "is_none_or",
  "filter", "filter_map", "flat_map", "find", "find_map", "any", "all", "for_each", "inspect", "chain", "zip", "then", "then_some", "expect", "with_file_name", "with_extension", "get_or_init", "store", "set"]);
const CLOSURE_METHODS = new Set(["map", "and_then", "map_or", "map_or_else", "is_some_and", "is_ok_and", "is_none_or", "filter", "filter_map", "flat_map",
  "find", "find_map", "any", "all", "for_each", "inspect", "then"]);
const PLAIN_MACROS = new Set(["format", "print", "println", "eprint", "eprintln", "write", "writeln", "assert", "assert_eq", "assert_ne", "debug_assert",
  "debug_assert_eq", "debug_assert_ne", "vec", "matches", "panic"]);
/** Standard wrappers around a value or a closure. */
const PLAIN_WRAPPERS = new Set(["LazyLock", "LazyCell", "OnceLock", "OnceCell", "Mutex", "RwLock", "RefCell", "Cell"]);
/** Ways to take a path apart, and so to rebuild any of its ancestors. */
const PATH_SPLITS = new Set(["components", "iter_mut", "split", "rsplit", "splitn", "rsplitn", "split_once", "rsplit_once", "rfind", "split_at", "strip_suffix"]);
const CONTROL_WORDS = new Set(["if", "while", "match", "for", "in", "return", "let", "else", "loop", "move", "as", "mut", "ref"]);

/**
 * Whether a path that starts at `current_exe()` may climb out of Cargo's target directory. A program
 * Cargo builds is at least two directories below the repository root (`target/debug/app`; tests are
 * deeper), so one or two steps up stay in the target directory and three can reach the sources. A
 * program that looks for its data beside itself (`../Resources`, `../share/app`) therefore reads no
 * other crate; Storytold's crates/text does this, and every VectorCraft change selected the crates
 * above it (2026-12-24).
 *
 * Steps are counted through variables, loops, closures, `match` arms and functions of this file, and
 * added up where branches meet, so the count is never too low. Everything this cannot count escapes:
 * `.ancestors()` (except a search for Cargo's own `build` or `deps` folder), `.pop()`, a path taken
 * apart, a climb on a field, and a call to a function defined elsewhere.
 * `returns`: functions of this file that hand out such a path, and `stores`: fields and statics that
 * keep one. Climbs from those count in full, wherever in the crate they are.
 */
function executableEscapesTarget(tokens: readonly RustToken[], scan: {
  isExecutable: (i: number) => boolean; identifier: (i: number) => boolean; callAt: (i: number) => boolean; chainStart: (end: number) => number;
  key: (i: number) => string; functions: ReadonlyArray<{ name: string; open: number; close: number }>; owned: ReadonlySet<string>;
  returned: (open: number, close: number) => Array<[number, number]>;
}): { escapes: boolean; returns: Set<string>; stores: Set<string> } {
  const { isExecutable, identifier, chainStart, key, functions } = scan;
  const ESCAPED = 3;
  const value = (i: number) => tokens[i]?.value;
  const method = (i: number) => identifier(i) && value(i - 1) === "." && value(i + 1) === "(";
  const receiver = (i: number): [number, number] => [chainStart(i - 1), i - 1];
  // End of the statement starting at `i`, blocks included.
  const statementEnd = (i: number) => {
    for (let depth = 0; i < tokens.length; i++) {
      if (["(", "[", "{"].includes(value(i)!)) depth++;
      else if ([")", "]", "}"].includes(value(i)!)) { if (!depth) break; depth--; }
      else if (!depth && value(i) === ";") break;
    }
    return i;
  };
  // `.ancestors().find(|p| p.file_name()... == "build")`: Cargo's own folder, at most two steps below the root.
  const cargoFolderSearch = (i: number) => {
    if (value(i + 2) !== ")" || value(i + 3) !== "." || value(i + 4) !== "find" || value(i + 5) !== "(") return false;
    const close = closingToken(tokens, i + 5);
    if (close < 0) return false;
    const body = tokens.slice(i + 6, close);
    const text = body.map(token => token.value).join(" ");
    const literals = body.filter(token => token.value === "string");
    return literals.length === 1 && ["build", "deps"].includes(literals[0]!.literal ?? "")
      && /^\| (\w+) \| \1 \. file_name \( \) \. is_some_and \( \| (\w+) \| \2 = = string \)$/.test(text);
  };
  const climb = (i: number): number => {
    const literal = tokens[i]!.literal;
    if (literal !== undefined) return literal.split(/[\\/]/).filter(part => part === "..").length;
    // A string whose escapes were not decoded may hold anything.
    if (value(i) === "string") return ESCAPED;
    // `.and_then(Path::parent)`, `Path::parent(dir)`.
    if (value(i - 1) === ":" && value(i - 2) === ":") return value(i) === "parent" ? 1 : value(i) === "ancestors" ? ESCAPED : 0;
    if (!method(i)) return 0;
    if (value(i) === "parent") return 1;
    if (value(i) === "ancestors") return cargoFolderSearch(i) ? 2 : ESCAPED;
    return 0;
  };
  // `impl Type {` and `impl Trait for Type {` blocks: `Type::new(` is not another type's `new`.
  const impls: Array<{ type: string; open: number; close: number }> = [];
  for (let i = 0; i < tokens.length; i++) {
    if (value(i) !== "impl" || !["}", ";", "]", "{", undefined, "unsafe"].includes(value(i - 1))) continue;
    let type = "", angle = 0, open = i + 1;
    for (; open < tokens.length && value(open) !== "{" && value(open) !== ";"; open++) {
      if (value(open) === "<") angle++;
      else if (value(open) === ">" && value(open - 1) !== "-") angle--;
      else if (!angle && value(open) === "where") break;
      else if (!angle && identifier(open) && value(open) !== "for") type = value(open)!;
    }
    while (open < tokens.length && value(open) !== "{") open++;
    const close = closingToken(tokens, open);
    if (close >= 0) impls.push({ type, open, close });
  }
  type Body = { index: number; type?: string; params: string[]; ranges: Array<[number, number]> };
  const byName = new Map<string, Body[]>();
  /** Functions returning a list, whose `.pop()` takes an element and climbs nothing. */
  const lists = new Set<string>();
  for (const [index, { name, open, close }] of functions.entries()) {
    let start = open;
    while (start > 0 && !(value(start) === "fn" && value(start + 1) === name)) start--;
    const params: string[] = [];
    for (let k = start + 2; k < open; k++) {
      if (identifier(k) && value(k + 1) === ":" && value(k + 2) !== ":" && value(k - 1) !== ":") params.push(`${index}\0${value(k)}`);
      if (value(k) === "-" && value(k + 1) === ">" && tokens.slice(k, open).some(token => token.value === "Vec")) lists.add(name);
    }
    const type = impls.filter(block => block.open < open && close < block.close).at(-1)?.type;
    (byName.get(name) ?? byName.set(name, []).get(name)!).push({ index, type, params, ranges: scan.returned(open, close) });
  }
  /** This file's functions a call at `i` may reach. */
  const callees = (i: number): Body[] => {
    const bodies = byName.get(value(i)!);
    if (!bodies || value(i - 1) === "fn") return [];
    if (value(i - 1) === ".") return bodies.filter(body => body.type !== undefined);
    if (value(i - 1) !== ":" || value(i - 2) !== ":") return bodies;
    const qualifier = value(i - 3) ?? "";
    if (qualifier === "Self" || qualifier === ">") return bodies;
    return /^[A-Z]/.test(qualifier) ? bodies.filter(body => body.type === qualifier) : bodies.filter(body => body.type === undefined);
  };

  const depths = new Map<string, number>();
  const returns = new Map<number, number>();
  let changed = true;
  const raise = <K>(map: Map<K, number>, name: K, depth: number) => {
    if ((map.get(name) ?? -1) < depth) { map.set(name, depth); changed = true; }
  };
  /** Steps up from the executable a range may have taken; undefined when nothing in it starts there. */
  const depthIn = (from: number, to: number): number | undefined => {
    let base: number | undefined, steps = 0;
    for (let k = from; k < to; k++) {
      const here = isExecutable(k) ? 0 : !identifier(k) ? undefined
        : Math.max(depths.get(key(k)) ?? -1, ...(value(k + 1) === "(" ? callees(k).map(body => returns.get(body.index) ?? -1) : []));
      if (here !== undefined && here >= 0) base = Math.max(base ?? 0, here);
      steps += climb(k);
    }
    return base === undefined ? undefined : Math.min(ESCAPED, base + steps);
  };

  const bindings: Array<{ names: string[]; from: number; to: number }> = [];
  const names = (from: number, to: number) => {
    const found: string[] = [];
    for (let k = from; k < to; k++) if (identifier(k) && !CONTROL_WORDS.has(value(k)!) && /^[a-z_]/.test(value(k)!)) found.push(key(k));
    return found;
  };
  for (let i = 0; i < tokens.length; i++) {
    if (value(i) === "let" || value(i) === "for") {
      const separator = value(i) === "let" ? "=" : "in";
      let j = i + 1;
      while (j < tokens.length && value(j) !== separator && ![";", "}"].includes(value(j)!)) j++;
      if (value(j) !== separator) continue;
      const conditional = value(i) === "for" || ["if", "while", "&"].includes(value(i - 1) ?? "");
      let to = conditional ? j + 1 : statementEnd(j + 1);
      if (conditional) for (let depth = 0; to < tokens.length; to++) {
        if (["(", "["].includes(value(to)!)) depth++;
        else if ([")", "]"].includes(value(to)!)) depth--;
        else if (!depth && ["{", ";"].includes(value(to)!)) break;
      }
      bindings.push({ names: names(i + 1, j), from: j + 1, to });
    } else if (identifier(i) && value(i + 1) === "=" && !["=", ">"].includes(value(i + 2) ?? "") && [";", "{", "}", "*", ">"].includes(value(i - 1) ?? "")) {
      bindings.push({ names: [key(i)], from: i + 2, to: statementEnd(i + 2) });
    } else if (value(i) === "match") {
      let open = i + 1;
      for (let depth = 0; open < tokens.length; open++) {
        if (["(", "["].includes(value(open)!)) depth++;
        else if ([")", "]"].includes(value(open)!)) depth--;
        else if (!depth && value(open) === "{") break;
      }
      const close = closingToken(tokens, open);
      // Over-inclusive: every name before a `=>` of the body, whichever `match` it belongs to.
      for (let k = open + 1; k < close; k++) {
        if (value(k) !== "=" || value(k + 1) !== ">") continue;
        let start = k - 1;
        for (let depth = 0; start > open; start--) {
          if ([")", "]"].includes(value(start)!)) depth++;
          else if (["(", "["].includes(value(start)!)) depth--;
          else if (!depth && [",", "{", "}", ";"].includes(value(start)!)) break;
        }
        bindings.push({ names: names(start + 1, k), from: i + 1, to: open });
      }
    } else if (value(i) === "|" && ["(", ",", "move"].includes(value(i - 1) ?? "") && value(i + 1) !== "|") {
      // A closure's parameters come from what the method taking it was called on.
      let open = i - 1;
      for (let depth = 0; open >= 0; open--) {
        if ([")", "]", "}"].includes(value(open)!)) depth++;
        else if (["(", "[", "{"].includes(value(open)!)) { if (!depth) break; depth--; }
      }
      let end = i + 1;
      while (end < tokens.length && value(end) !== "|") end++;
      if (method(open - 1)) { const [from, to] = receiver(open - 1); bindings.push({ names: names(i + 1, end), from, to }); }
    }
    if (method(i) && ["push", "push_back", "extend", "insert", "get_or_init"].includes(value(i)!) && identifier(i - 2)) {
      const close = closingToken(tokens, i + 1);
      if (close >= 0) bindings.push({ names: [key(i - 2)], from: i + 2, to: close });
    }
  }

  let escapes = false;
  while (changed && !escapes) {
    changed = false;
    for (const { names: bound, from, to } of bindings) {
      const depth = depthIn(from, to);
      if (depth !== undefined) for (const name of bound) raise(depths, name, depth);
    }
    for (const bodies of byName.values()) for (const { index, ranges } of bodies) for (const [from, to] of ranges) {
      const depth = depthIn(from, to);
      if (depth !== undefined) raise(returns, index, depth);
    }
    for (let i = 0; i < tokens.length && !escapes; i++) {
      // Steps up, and other ways to reach an ancestor.
      if (method(i)) {
        const [from, to] = receiver(i);
        const depth = depthIn(from, to);
        const steps = climb(i);
        if (depth !== undefined) {
          if (steps && (value(i) === "ancestors" ? steps >= ESCAPED : depth + steps >= ESCAPED)) escapes = true;
          if (PATH_SPLITS.has(value(i)!)) escapes = true;
          if (value(i) === "pop" && !(identifier(i - 2) && !scan.owned.has(key(i - 2)) && bindings.some(({ names: bound, from: a, to: b }) => bound.includes(key(i - 2))
            && tokens.slice(a, b).some((token, at) => ["collect", "vec", "Vec"].includes(token.value) || (lists.has(token.value) && value(a + at + 1) === "("))))) escapes = true;
        }
        // A field may hold the path: where it was set is not followed.
        if (steps) for (let k = from; k < to; k++) if (identifier(k) && value(k - 1) === "." && value(k + 1) !== "(" && value(k) !== "await") escapes = true;
      } else if (climb(i)) {
        if (value(i + 1) === "(") {
          const close = closingToken(tokens, i + 1);
          if (close < 0 || (depthIn(i + 2, close) ?? -ESCAPED) + climb(i) >= ESCAPED) escapes = true;
        }
        let open = i - 1;
        for (let depth = 0; open >= 0; open--) {
          if ([")", "]"].includes(value(open)!)) depth++;
          else if (["(", "["].includes(value(open)!)) { if (!depth) break; depth--; }
          else if (!depth && [";", "{", "}"].includes(value(open)!)) { open = -1; break; }
        }
        // An attribute (`#[path = "../list.rs"]`) is not an expression.
        if (open >= 0 && value(open - 1) !== "#") {
          const close = closingToken(tokens, open);
          const depth = depthIn(chainStart(open), close < 0 ? tokens.length : close);
          // `p.push("..")` climbs in place, as often as it runs.
          if (depth !== undefined && (depth >= ESCAPED || (value(open - 1) === "push" && scan.owned.has(key(open - 3))))) escapes = true;
        }
      }
      if (value(i) === "ParentDir") escapes = true;
      // What the path is given to.
      if (value(i + 1) !== "(" && !(value(i + 1) === "!" && ["(", "[", "{"].includes(value(i + 2) ?? ""))) continue;
      if (!identifier(i) || value(i - 1) === "fn" || CONTROL_WORDS.has(value(i)!)) continue;
      const macro = value(i + 1) === "!";
      const open = macro ? i + 2 : i + 1;
      const close = closingToken(tokens, open);
      if (close < 0) { escapes = true; break; }
      // `x.map(|..| ..)` is the standard method, also in a file with a `fn map` of its own; `self.map(..)` is not.
      const closure = method(i) && CLOSURE_METHODS.has(value(i)!) && value(i - 2) !== "self" && ["|", "move"].includes(value(open + 1) ?? "");
      const own = macro || closure ? [] : callees(i);
      const given = depthIn(open + 1, close);
      if (method(i) && CLOSURE_METHODS.has(value(i)!)) {
        // `.map(helper)`: the receiver is handed to a named function.
        const on = depthIn(...receiver(i));
        const argument = tokens.slice(open + 1, close).map(token => token.value);
        const last = argument.at(-1) ?? "";
        if (on !== undefined && /^\w+(?: : : \w+)*$/.test(argument.join(" "))) {
          const target = byName.get(last);
          if (target) for (const { params } of target) for (const param of params) raise(depths, param, on);
          else if (!STD_PATH_TYPES.has(argument.at(-4) ?? argument[0]!)) escapes = true;
        }
      }
      if (given === undefined) continue;
      for (const { params } of own) for (const param of params) raise(depths, param, given);
      const plain = macro ? PLAIN_MACROS.has(value(i)!) : method(i) ? PLAIN_PATH_METHODS.has(value(i)!)
        : ["Some", "Ok", "Err", "drop"].includes(value(i)!) || (value(i - 1) === ":" && (STD_PATH_TYPES.has(value(i - 3) ?? "") || PLAIN_WRAPPERS.has(value(i - 3) ?? "")));
      if (!own.length && !plain) escapes = true;
    }
  }
  const stores = new Set<string>();
  const keep = (name: number, from: number, to: number) => { if (depthIn(from, to) !== undefined) stores.add(value(name)!); };
  if (!escapes) for (let i = 0; i < tokens.length; i++) {
    if (!identifier(i)) continue;
    if (value(i) === "static" || value(i) === "const") {
      const name = value(i + 1) === "mut" ? i + 2 : i + 1;
      if (identifier(name) && value(name + 1) === ":") keep(name, name + 2, statementEnd(name + 2));
    } else if (["{", ",", "]"].includes(value(i - 1) ?? "") && value(i + 1) === ":" && value(i + 2) !== ":") {
      // `Folder { dir: path, .. }`; also takes in declarations, which name no path.
      let to = i + 2;
      for (let depth = 0; to < tokens.length; to++) {
        if (["(", "[", "{"].includes(value(to)!)) depth++;
        else if ([")", "]", "}"].includes(value(to)!)) { if (!depth) break; depth--; }
        else if (!depth && value(to) === ",") break;
      }
      keep(i, i + 2, to);
    } else if (["{", ","].includes(value(i - 1) ?? "") && ["}", ","].includes(value(i + 1) ?? "")) keep(i, i, i + 1);
    else if (value(i - 1) === "." && value(i + 1) === "=" && value(i + 2) !== "=") keep(i, i + 2, statementEnd(i + 2));
    else if (value(i + 1) === "." && value(i + 3) === "(" && ["push", "push_back", "extend", "insert", "set", "store", "get_or_init"].includes(value(i + 2)!)) {
      const close = closingToken(tokens, i + 3);
      if (close >= 0) keep(i, i + 4, close);
    }
  }
  return { escapes, stores, returns: new Set([...returns.keys()].map(index => functions[index]!.name)) };
}

/**
 * Climbing out of a crate (`.parent()`, `.ancestors()`, `PathBuf::pop`, a `..` joined or formatted
 * onto a path) reaches other crates only from a path that starts at the crate: `CARGO_MANIFEST_DIR`,
 * `CARGO_WORKSPACE_DIR`, `file!()`, the current directory or executable, a relative `..` given to a
 * path function (the current directory is the crate under `cargo test`), a variable bound from one
 * (`let`, `for`, `if let`), or a call to a function of the crate whose body starts from one. A climb on
 * a temporary directory, a script's own folder or test data no longer makes the crate read every
 * other crate (Storytold, 2026-12-08: `create_dir_all(path.parent())` in 85 `crates/engine` files).
 * `anchored`: a climb this file shows to start at the crate. `calls`: functions a climb's receiver
 * calls or derives from, for the caller to check against the crate's `anchorFunctions` (functions
 * whose body names a starting point; `functionCalls` lets the caller close that over calls).
 * Not followed: a crate path passed as an argument or stored in a field and climbed elsewhere.
 * A climb from `current_exe()` alone counts only when it can leave the target directory: see
 * `executableEscapesTarget`.
 */
function rustNavigation(tokens: readonly RustToken[]): { anchored: boolean; calls: string[]; stores: string[]; anchorFunctions: string[]; functionCalls: Record<string, string[]>; named: string[] } {
  const isExecutable = (i: number) => tokens[i]!.value === "current_exe" && tokens[i + 1]?.value === "(";
  const isCrateStart = (i: number) => {
    const token = tokens[i]!;
    if (["CARGO_MANIFEST_DIR", "CARGO_WORKSPACE_DIR"].includes(token.literal ?? "")) return true;
    if (token.value === "file" && tokens[i + 1]?.value === "!") return true;
    return token.value === "current_dir" && tokens[i + 1]?.value === "(";
  };
  const isStart = (i: number) => isCrateStart(i) || isExecutable(i);
  const identifier = (i: number) => /^[A-Za-z_]/.test(tokens[i]?.value ?? "") && tokens[i]!.literal === undefined;
  // A call that may reach a function of this crate: a free call, `Type::f(` other than the standard
  // library's path and string types, or `self.f(`. Other method calls (`x.join(`, `p.new(`) name methods
  // of std or of values the walk does not follow, and would match crate functions sharing their name.
  const callAt = (i: number) => {
    if (!identifier(i) || tokens[i + 1]?.value !== "(" || tokens[i - 1]?.value === "fn") return false;
    if (tokens[i - 1]?.value === ".") return tokens[i - 2]?.value === "self";
    if (tokens[i - 1]?.value === ":" && tokens[i - 2]?.value === ":") return !STD_PATH_TYPES.has(tokens[i - 3]?.value ?? "");
    return true;
  };
  // The method chain or path expression ending just before `end` (exclusive).
  const chainStart = (end: number) => {
    let j = end - 1;
    while (j >= 0) {
      const value = tokens[j]!.value;
      if (value === ")" || value === "]") { const open = openingToken(tokens, j); if (open < 0) break; j = open - 1; continue; }
      if (identifier(j) || tokens[j]!.literal !== undefined || [".", ":", "?", "!", "&", "*"].includes(value)) { j--; continue; }
      break;
    }
    return j + 1;
  };
  // Function bodies, innermost first: a variable is local to the function that binds it, so a `path`
  // bound from the crate in one test does not make another test's `path` start at the crate.
  const functions: Array<{ name: string; open: number; close: number; returnsPath: boolean }> = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.value !== "fn" || !identifier(i + 1)) continue;
    let open = i + 2;
    let arrow = -1;
    // The `;` of an array type (`-> [PathBuf; 3]`) does not end the signature.
    for (let depth = 0; open < tokens.length && (depth > 0 || (tokens[open]!.value !== "{" && tokens[open]!.value !== ";")); open++) {
      if (tokens[open]!.value === "[") depth++;
      else if (tokens[open]!.value === "]") depth--;
      if (tokens[open]!.value === "-" && tokens[open + 1]?.value === ">") arrow = open;
    }
    if (tokens[open]?.value !== "{") continue;
    const close = closingToken(tokens, open);
    // The declared return type names a path (`PathBuf`, `&Path`, `Option<PathBuf>`, `impl AsRef<Path>`, a `String`).
    const returnsPath = arrow >= 0 && tokens.slice(arrow + 2, open).some(token => PATH_RETURN_TYPES.has(token.value));
    if (close >= 0) functions.push({ name: tokens[i + 1]!.value, open, close, returnsPath });
  }
  const scope = new Int32Array(tokens.length).fill(-1);
  [...functions.entries()].sort(([, a], [, b]) => (b.close - b.open) - (a.close - a.open))
    .forEach(([index, { open, close }]) => scope.fill(index, open, close + 1));
  const key = (k: number) => `${scope[k]}\0${tokens[k]!.value}`;
  // Variables bound from a starting point, the functions other variables derive from, and variables
  // that hold an owned path (so `.pop()` on them climbs, unlike `Vec::pop`).
  const tainted = new Set<string>();
  /** The tainted variables that start at the crate itself, not only at the running executable. */
  const crateTainted = new Set<string>();
  const derived = new Map<string, Set<string>>();
  const owned = new Set<string>();
  const bindings: Array<{ names: string[]; from: number; to: number }> = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.value !== "let" && tokens[i]!.value !== "for") continue;
    const separator = tokens[i]!.value === "let" ? "=" : "in";
    let j = i + 1;
    const names: string[] = [];
    let typed = false;
    for (; j < tokens.length && tokens[j]!.value !== separator && ![";", "{", "}"].includes(tokens[j]!.value); j++) {
      // `let name: Type =`: the type is not a binding.
      if (tokens[j]!.value === ":" && tokens[j + 1]?.value !== ":" && tokens[j - 1]?.value !== ":") typed = true;
      if (!typed && identifier(j) && !["mut", "ref", "Some", "Ok", "Err"].includes(tokens[j]!.value)) names.push(key(j));
    }
    if (tokens[j]?.value !== separator || tokens[j + 1]?.value === "=") continue;
    let to = j + 1;
    for (let depth = 0; to < tokens.length; to++) {
      const value = tokens[to]!.value;
      if (value === "(" || value === "[") depth++;
      else if (value === ")" || value === "]") depth--;
      else if (!depth && (value === ";" || value === "{" || value === "}")) break;
    }
    bindings.push({ names, from: j + 1, to });
    const annotation = typed ? tokens.slice(i + 1, j).findIndex(token => token.value === ":") : -1;
    const declared = annotation >= 0 ? tokens[i + 1 + annotation + 1]?.value : undefined;
    const value = tokens.slice(j + 1, to);
    const ownsPath = declared !== undefined ? declared === "PathBuf"
      : value.some(token => OWNED_PATH_TOKENS.has(token.value)) && !value.some(token => ["collect", "vec", "Vec"].includes(token.value));
    if (separator === "=" && ownsPath) for (const name of names) owned.add(name);
  }
  const startsIn = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (isStart(k) || (identifier(k) && tainted.has(key(k)))) return true;
    return false;
  };
  const startsAtCrate = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (isCrateStart(k) || (identifier(k) && crateTainted.has(key(k)))) return true;
    return false;
  };
  const callsIn = (from: number, to: number) => {
    const calls = new Set<string>();
    for (let k = from; k < to; k++) {
      if (callAt(k)) calls.add(tokens[k]!.value);
      else if (identifier(k) && (tokens[k - 1]?.value === "." || /^[A-Z][A-Z0-9_]*$/.test(tokens[k]!.value))) calls.add(`.${tokens[k]!.value}`);
      if (identifier(k)) for (const name of derived.get(key(k)) ?? []) calls.add(name);
    }
    return calls;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const { names, from, to } of bindings) {
      const starts = startsIn(from, to);
      const atCrate = starts && startsAtCrate(from, to);
      const calls = callsIn(from, to);
      for (const name of names) {
        if (starts && !tainted.has(name)) { tainted.add(name); changed = true; }
        if (atCrate && !crateTainted.has(name)) { crateTainted.add(name); changed = true; }
        const set = derived.get(name) ?? new Set<string>();
        const size = set.size;
        for (const call of calls) set.add(call);
        derived.set(name, set);
        if (set.size !== size) changed = true;
      }
    }
  }
  // What a function body returns: its tail expression and every `return` expression.
  const returned = (open: number, close: number) => {
    const ranges: Array<[number, number]> = [];
    let tail = open + 1;
    for (let k = open + 1, depth = 0; k < close; k++) {
      const value = tokens[k]!.value;
      if (value === "(" || value === "[" || value === "{") depth++;
      else if (value === ")" || value === "]" || value === "}") depth--;
      else if (!depth && value === ";") tail = k + 1;
      if (value === "return") {
        let end = k + 1;
        for (let inner = 0; end < close; end++) {
          const v = tokens[end]!.value;
          if (v === "(" || v === "[" || v === "{") inner++;
          else if (v === ")" || v === "]" || v === "}") { if (!inner) break; inner--; }
          else if (!inner && (v === ";" || v === ",")) break;
        }
        ranges.push([k + 1, end]);
      }
    }
    ranges.push([tail, close]);
    return ranges;
  };
  const executable = tokens.some((_, i) => isExecutable(i))
    ? executableEscapesTarget(tokens, { isExecutable, identifier, callAt, chainStart, key, functions, owned, returned }) : undefined;
  let anchored = false;
  const calls = new Set<string>();
  const named: string[] = [];
  const judge = (from: number, to: number) => {
    if (startsAtCrate(from, to) || (startsIn(from, to) && executable?.escapes !== false)) anchored = true;
    else for (const call of callsIn(from, to)) calls.add(call);
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.literal !== undefined) {
      const formatted = /\{[^}]*\}/.test(token.literal) && /(?:^|[\\/}])\.\.(?:[\\/{]|$)/.test(token.literal);
      if (!formatted && !(DOT_SEGMENTS.test(token.literal) && token.literal.includes(".."))) continue;
      // The call or macro the literal is an argument of.
      let open = i - 1;
      for (let depth = 0; open >= 0; open--) {
        const value = tokens[open]!.value;
        if (value === ")" || value === "]") depth++;
        else if (value === "(" || value === "[") { if (!depth) break; depth--; }
        else if (!depth && [";", "{", "}"].includes(value)) { open = -1; break; }
      }
      if (open < 0 || tokens[open]!.value !== "(") continue;
      const callee = tokens[open - 1]?.value === "!" ? tokens[open - 2]?.value : tokens[open - 1]?.value;
      if (!formatted && CWD_PATH_CALLS.has(callee ?? "") && tokens[open - 2]?.value !== ".") { anchored = true; continue; }
      const close = closingToken(tokens, open);
      const from = chainStart(open), to = close < 0 ? tokens.length : close;
      // `format!("{}/../../assets/fonts/{file}", env!("CARGO_MANIFEST_DIR"))`: from the crate into a named
      // folder. That folder is a path literal of the crate, as `join("../../assets/fonts")` is.
      const rest = /^\{[^}]*\}\/?([^{]*)/.exec(token.literal)?.[1]?.replace(/\\/g, "/");
      if (formatted && rest !== undefined && /^(?:\.\.\/)+[^./][^/]*\//.test(rest) && startsIn(from, to)) {
        named.push(rest.slice(0, rest.lastIndexOf("/") + 1));
        continue;
      }
      judge(from, to);
      continue;
    }
    if (tokens[i - 1]?.value !== "." || tokens[i + 1]?.value !== "(") continue;
    const popsPath = token.value === "pop" && identifier(i - 2) && owned.has(key(i - 2));
    if (token.value === "parent" || token.value === "ancestors" || popsPath) judge(chainStart(i - 1), i - 1);
  }
  // Functions that return a path starting at the crate, and for each function returning a path, the
  // calls its returned expressions make: through those alone can it hand out a path from the crate.
  // A function returning anything else (a list of rows, a save plan) never does, whatever it calls
  // (Storytold: ui-egui `rows()` calls `new`, `from`, `default`, names some path helper also has).
  const anchorFunctions: string[] = [];
  const functionCalls: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const { name, open, close, returnsPath } of functions) {
    if (!returnsPath) continue;
    const ranges = returned(open, close);
    if (ranges.some(([from, to]) => startsIn(from, to)) || executable?.returns.has(name)) anchorFunctions.push(name);
    functionCalls[name] = [...new Set([...(functionCalls[name] ?? []), ...ranges.flatMap(([from, to]) => [...callsIn(from, to)])])];
  }
  // Fields and statics keeping a path from the executable, as `.name`: a climb from one, here or in
  // another file of the crate, counts in full.
  for (const store of executable?.stores ?? []) anchorFunctions.push(`.${store}`);
  return { anchored, calls: [...calls].filter(call => !call.startsWith(".")), stores: [...calls].filter(call => call.startsWith(".")), anchorFunctions, functionCalls, named };
}

/** The file modules a Rust file declares at its top level (`mod name;`, any visibility), each with whether
 * exactly `#[cfg(test)]` is among its attributes, and whether the file itself is `#![cfg(test)]`.
 * `unclear` when a declaration's file cannot be told from its name (`#[path]`, `cfg_attr`) or a file
 * module is declared inside an inline module or another block. */
function rustFileModules(tokens: readonly RustToken[]): { testOnly: boolean; unclear: boolean; modules: Array<{ name: string; test: boolean; path?: string }> } {
  const modules: Array<{ name: string; test: boolean; path?: string }> = [];
  let depth = 0, testOnly = false, unclear = false;
  let attributes: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i]!.value;
    if (value === "#") {
      let j = i + 1;
      const inner = tokens[j]?.value === "!";
      if (inner) j++;
      if (tokens[j]?.value === "[") {
        const start = j + 1;
        let nested = 1;
        for (j++; j < tokens.length && nested; j++) nested += tokens[j]!.value === "[" ? 1 : tokens[j]!.value === "]" ? -1 : 0;
        const text = tokens.slice(start, j - 1).map(token => token.literal === undefined ? token.value : JSON.stringify(token.literal)).join(" ");
        if (depth === 0 && inner && text === "cfg ( test )") testOnly = true;
        if (depth === 0 && !inner) attributes.push(text);
        i = j - 1;
        continue;
      }
    }
    if (value === "{" || value === "}" || value === ";") {
      depth += value === "{" ? 1 : value === "}" ? -1 : 0;
      attributes = [];
      continue;
    }
    if (value === "mod" && /^[A-Za-z_]/.test(tokens[i + 1]?.value ?? "") && tokens[i + 2]?.value === ";") {
      // A literal `#[path = "x.rs"]` on a top-level file module names its file (Storytold uses it for
      // test modules and shared support files); `cfg_attr` or a computed path cannot be followed.
      const paths = attributes.filter(attribute => /^path\b/.test(attribute));
      const literal = paths.length === 1 ? /^path = ("(?:[^"\\]|\\.)*")$/.exec(paths[0]!)?.[1] : undefined;
      let path: string | undefined;
      try { path = literal === undefined ? undefined : JSON.parse(literal) as string; } catch { path = undefined; }
      if (depth !== 0 || attributes.some(attribute => /^cfg_attr\b/.test(attribute)) || (paths.length && (path === undefined || /[\0\r\n\\]/.test(path)))) unclear = true;
      else modules.push({ name: tokens[i + 1]!.value, test: attributes.includes("cfg ( test )"), ...(path === undefined ? {} : { path }) });
      attributes = [];
      i += 2;
    }
  }
  return { testOnly, unclear, modules };
}

/** Workspace Rust files compiled only into test targets: a crate's unit tests (modules reached from a
 * lib or bin root only through `#[cfg(test)] mod name;`, or files that are `#![cfg(test)]`) or an
 * integration test target's module tree, following literal `#[path]` modules. A change to one can only
 * change those targets, plus whatever reads the crate's files without depending on it (`readers`: build
 * scripts, path literals, code that compiles or climbs out of its crate, a parent crate around a nested
 * one). A package is left out entirely when any of its module trees is unclear (`cfg_attr`, a computed
 * `#[path]`, file modules inside inline modules, a file that cannot be read or resolved), and a file
 * when other Rust code includes it from another crate or reads it as an asset. Storytold (2026-12-07): a change to `crates/ui-egui/src/canvas/tests.rs` selected 101 of 103
 * test files. */
function rustTestOnlyFiles(root: string, known: ReadonlySet<string>, packages: ReadonlyArray<{ pkg: CargoPackage; manifest: string }>,
  testTargets: Readonly<Record<string, unknown>>, edges: ReadonlyArray<{ from: string; to: string }>,
  assets: ReadonlySet<string>, pathModuleEdges: ReadonlySet<string>): { testOnly: Record<string, { tests: string[]; manifests: string[] }>; testCompilers: Record<string, string[]> } {
  const result: Record<string, { tests: string[]; manifests: string[] }> = {};
  // The test targets compiling each file in a test build, for files of clear packages no other crate includes.
  const testCompilers: Record<string, string[]> = {};
  const parsed = new Map<string, ReturnType<typeof rustFileModules> | undefined>();
  const modulesOf = (file: string) => {
    if (!parsed.has(file)) {
      let tokens: RustToken[] | undefined;
      try { tokens = rustTokens(readFileSync(resolve(root, file), "utf8")); } catch { tokens = undefined; }
      parsed.set(file, tokens && rustFileModules(tokens));
    }
    return parsed.get(file);
  };
  const included = new Set(edges.filter(edge => edge.from.endsWith(".rs") && !pathModuleEdges.has(`${edge.from}\0${edge.to}`)).map(edge => edge.to));
  // The package whose directory holds a file: crates reading that directory read the file too.
  const directoryOwner = (file: string) => packages.map(({ manifest }) => manifest)
    .filter(manifest => { const directory = posix.dirname(manifest); return directory === "." || file.startsWith(`${directory}/`); })
    .sort((a, b) => b.length - a.length)[0];
  // Every package's reach of a file: `#[path]` can compile one file into several crates, and it is
  // test-only only when each of them compiles it into tests.
  const all = new Map<string, { reached: Array<{ target: string; test: boolean }>; manifests: Set<string> }>();
  const unclearPackages = new Set<string>();
  for (const { pkg, manifest } of packages) {
    const reaches = new Map<string, Array<{ target: string; test: boolean }>>();
    let unclear = false;
    for (const target of pkg.targets) {
      if (target.kind.includes("custom-build")) continue;
      const start = repositoryPath(root, target.src_path, known);
      if (!start) { unclear = true; break; }
      const seen = new Set<string>();
      // `root`: the file's modules resolve beside it (a crate root, a mod.rs, or a file loaded by #[path], as rustc does).
      const pending: Array<{ file: string; test: boolean; root: boolean }> = [{ file: start, test: target.kind.includes("test"), root: true }];
      while (pending.length && !unclear) {
        const { file, test, root: isRoot } = pending.pop()!;
        const declared = modulesOf(file);
        if (!declared || declared.unclear) { unclear = true; break; }
        const here = test || declared.testOnly;
        if (seen.has(`${file}\0${here}`)) continue;
        seen.add(`${file}\0${here}`);
        reaches.set(file, [...(reaches.get(file) ?? []), { target: start, test: here }]);
        const directory = isRoot || /(?:^|\/)mod\.rs$/.test(file) ? posix.dirname(file) : file.slice(0, -".rs".length);
        for (const module of declared.modules) {
          if (module.path !== undefined) {
            const path = posix.normalize(posix.join(posix.dirname(file), module.path));
            if (!known.has(path) || !path.endsWith(".rs")) { unclear = true; break; }
            pending.push({ file: path, test: here || module.test, root: true });
            continue;
          }
          const candidates = [`${directory}/${module.name}.rs`, `${directory}/${module.name}/mod.rs`].map(path => path.replace(/^\.\//, "")).filter(path => known.has(path));
          if (candidates.length !== 1) { unclear = true; break; }
          pending.push({ file: candidates[0]!, test: here || module.test, root: false });
        }
      }
      if (unclear) break;
    }
    // An unclear package's files are never test-only; what it might compile from elsewhere through
    // `#[path]` or `include!` is already an edge in `included`.
    if (unclear) unclearPackages.add(manifest);
    for (const [file, reached] of reaches) {
      const entry = all.get(file) ?? { reached: [], manifests: new Set<string>() };
      if (unclear) entry.reached.push({ target: "", test: false });
      else entry.reached.push(...reached);
      entry.manifests.add(manifest);
      all.set(file, entry);
    }
  }
  for (const [file, { reached, manifests }] of all) {
    if (!included.has(file) && reached.every(reach => reach.target !== "")) {
      testCompilers[file] = [...new Set(reached.map(reach => reach.target).filter(target => Object.hasOwn(testTargets, target)))].sort();
    }
    if (!reached.every(reach => reach.test && Object.hasOwn(testTargets, reach.target)) || included.has(file) || assets.has(file)) continue;
    const owner = directoryOwner(file);
    if (owner && unclearPackages.has(owner)) continue;
    if (owner) manifests.add(owner);
    result[file] = { tests: [...new Set(reached.map(reach => reach.target))].sort(), manifests: [...manifests].sort() };
  }
  return { testOnly: result, testCompilers };
}

/** Doc-comment words that keep a fenced block Rust (rustdoc's doctest attributes). Any other word
 * (`text`, `toml`, `sh`, ...) makes the block another language unless `rust` is also given. */
const DOCTEST_ATTRIBUTE = /^(?:rust|ignore(?:-\S+)?|should_panic|no_run|compile_fail|edition\d{4}|standalone_crate|test_harness|allow_fail|E\d{4})$/;

/** Rustdoc compiles and runs the code blocks in doc comments (`///`, `//!`, `/** *\/`, `/*! *\/`)
 * as doctests, from the crate directory. The input scan skips comments, so this returns the code of
 * every block that may be Rust: fenced blocks with no other language and indented blocks, with
 * rustdoc's hidden-line `# ` prefix removed. */
function doctestCode(source: string): string {
  const code: string[] = [];
  for (const group of docComments(source)) {
    const indent = Math.min(...group.filter(line => line.trim()).map(line => /^\s*/.exec(line)![0].length));
    let fence: string | undefined; let rust = false; let previousBlank = true; let indented = false;
    for (const raw of group) {
      const line = raw.slice(Number.isFinite(indent) ? indent : 0);
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence === undefined && marker) {
        const words = marker[2]!.split(/[\s,{}.]+/).filter(Boolean);
        fence = marker[1]!; rust = !words.length || words.includes("rust") || words.every(word => DOCTEST_ATTRIBUTE.test(word));
      } else if (fence !== undefined && marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      else if (fence !== undefined) { if (rust) code.push(line.replace(/^\s*#(?: |$)/, "")); }
      // An indented block (four spaces after a blank line) is a doctest too.
      else if (/^ {4}/.test(line) && (previousBlank || indented)) { code.push(line.slice(4).replace(/^\s*#(?: |$)/, "")); indented = true; continue; }
      if (line.trim()) indented = false;
      previousBlank = !line.trim();
    }
  }
  return code.join("\n");
}

/** The text of each doc comment in a file, as lines: a run of `///` or `//!` lines, or one `/** *\/`
 * or `/*! *\/` block (leading `*` removed). Strings, character literals and plain comments are skipped
 * the way the input scan skips them, so a `"/**"` glob or a commented-out `///` is not a doc comment. */
function docComments(source: string): string[][] {
  const groups: string[][] = [];
  let lineGroup: string[] | undefined; let lineGroupEnd = -1;
  for (let i = 0; i < source.length;) {
    if (source.startsWith("//", i)) {
      const end = source.indexOf("\n", i) < 0 ? source.length : source.indexOf("\n", i);
      const doc = /^\/\/(?:\/(?!\/)|!)(.*)$/.exec(source.slice(i, end).replace(/\r$/, ""));
      if (doc) {
        if (!lineGroup || !/^[ \t]*\r?\n[ \t]*$/.test(source.slice(lineGroupEnd, i))) groups.push(lineGroup = []);
        lineGroup.push(doc[1]!); lineGroupEnd = end;
      }
      i = end; continue;
    }
    if (source.startsWith("/*", i)) {
      const start = i; let depth = 1; i += 2;
      while (i < source.length && depth) {
        if (source.startsWith("/*", i)) { depth++; i += 2; }
        else if (source.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      if (/^\/\*(?:\*(?![*/])|!)/.test(source.slice(start, start + 4))) {
        const lines = source.slice(start + 3, depth ? i : i - 2).split(/\r?\n/);
        const starred = lines.slice(1).filter(line => line.trim()).every(line => /^\s*\*/.test(line));
        groups.push(starred ? lines.map((line, index) => index ? line.replace(/^\s*\*/, "") : line) : lines);
      }
      continue;
    }
    const raw = /^[bc]?r(#{0,255})"/.exec(source.slice(i, i + 260));
    if (raw) { const end = source.indexOf(`"${raw[1]}`, i + raw[0].length); i = end < 0 ? source.length : end + raw[1]!.length + 1; continue; }
    if (source[i] === '"') { for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++; i++; continue; }
    const character = /^'(?:\\.|[^'\\\n])'/.exec(source.slice(i, i + 4));
    if (character) { i += character[0].length; continue; }
    const identifier = /^[A-Za-z0-9_]+/.exec(source.slice(i, i + 256));
    i += identifier ? identifier[0].length : 1;
  }
  return groups;
}

/** The inputs of a Rust file's code and of its doctests. */
function rustSourceInputs(source: string, options: { library?: boolean } = {}): ReturnType<typeof rustInputs> {
  const code = rustInputs(source, options);
  const docs = code && rustInputs(doctestCode(source));
  if (!code || !docs) return undefined;
  // Doctest inputs are marked: rustdoc compiles them from a generated file, so only crate-local ones are modelled.
  const merged: Record<string, unknown> = { ...code, inputs: [...code.inputs, ...docs.inputs.map(input => ({ ...input, doctest: true }))], paths: [...code.paths, ...docs.paths] };
  // Each flag is set when either scan sets it. Combining them by key keeps that true for a flag
  // rustInputs gains later (such as one #250 adds), instead of silently dropping the doctests' value.
  for (const [key, value] of Object.entries(docs)) if (typeof value === "boolean") merged[key] = merged[key] === true || value;
  merged.climbCalls = [...new Set([...code.climbCalls, ...docs.climbCalls])];
  merged.climbStores = [...new Set([...code.climbStores, ...docs.climbStores])];
  merged.words = [...new Set([...code.words, ...docs.words])];
  merged.anchorFunctions = [...new Set([...code.anchorFunctions, ...docs.anchorFunctions])];
  merged.functionCalls = Object.assign(Object.create(null) as Record<string, string[]>, docs.functionCalls, code.functionCalls);
  return merged as NonNullable<ReturnType<typeof rustInputs>>;
}

/** A string that names a file or directory rather than ordinary text. */
function pathLike(value: string): boolean {
  if (!value || value.length > 4096 || /[\0\r\n]/.test(value)) return false;
  if (value === "." || value === "..") return true;
  return /[\\/]/.test(value) && !/\s/.test(value) || /(?:^|[\\/])(?:Cargo\.(?:toml|lock)|[^\\/\s]+\.rs)$/.test(value);
}

export function analyzeRustMetadata(context: AdapterContext, output: string, resolveFeatures?: CargoFeatureResolver, host?: RustHost): AdapterContribution {
  const result = contribution(rustAdapter);
  if (context.files.some(file => /(?:^|\/)\.cargo\/config(?:\.toml)?$/.test(file) && changesBuild(resolve(context.repoPath, file), host))) {
    result.blockers.push("Custom Cargo configuration requires full validation");
  }
  try {
    const metadata = parseCargoMetadata(output);
    const root = realpathSync(resolve(context.repoPath));
    if (realpathSync(metadata.workspace_root) !== root) {
      result.blockers.push("Rust support requires a Cargo workspace or crate at the repository root");
      return result;
    }
    const known = new Set(context.files);
    const members = metadata.packages.filter(pkg => metadata.workspace_members.includes(pkg.id));
    // Plain `cargo test` tests only the root package of a non-virtual workspace, or `default-members`.
    // Selecting another member would run tests the full invocation never runs, so only these crates'
    // targets are tests; other members stay sources whose changes reach their tested dependents.
    const defaults = metadata.workspace_default_members;
    if (!defaults) result.blockers.push("Cargo metadata without default workspace members requires full validation; use Cargo 1.71 or later");
    const tested = new Set(defaults ?? []);
    result.rustAllMembersTested = defaults !== undefined && metadata.workspace_members.every(id => tested.has(id));
    if (new Set(members.map(pkg => pkg.name)).size !== members.length) {
      result.blockers.push("Ambiguous Cargo workspace package names require full validation");
      return result;
    }
    // `cargo test -p NAME` and `cargo tree -p NAME` stop with "specification is ambiguous" when a
    // dependency has a member's name (an older release of the same crate, say). Name such a member
    // NAME@VERSION, which Cargo accepts, or fall back when even that cannot tell them apart.
    const specs = new Map<string, string>();
    for (const pkg of members) {
      const named = metadata.packages.filter(other => other.name === pkg.name);
      if (named.length === 1) specs.set(pkg.id, pkg.name);
      else if (pkg.version && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version) && named.filter(other => other.version === pkg.version).length === 1) {
        specs.set(pkg.id, `${pkg.name}@${pkg.version}`);
      } else result.blockers.push(`Cargo package ${pkg.name} has no unambiguous package specification; full validation required`);
    }
    const spec = (pkg: CargoPackage) => specs.get(pkg.id) ?? pkg.name;
    const packages: Array<{ pkg: CargoPackage; directory: string; manifest: string }> = [];
    for (const pkg of members) {
      const manifest = repositoryPath(root, pkg.manifest_path, known);
      if (!manifest || !/(?:^|\/)Cargo\.toml$/.test(manifest)) {
        result.blockers.push(`Rust package ${pkg.name} has an unavailable or external manifest`);
        continue;
      }
      const directory = dirname(manifest) === "." ? "" : dirname(manifest);
      packages.push({ pkg, manifest, directory });
      result.sourcePaths.push(manifest);
    }
    // Deepest package wins, regardless of Cargo's package ordering.
    packages.sort((a, b) => b.directory.length - a.directory.length || a.directory.localeCompare(b.directory));
    const manifests = new Set(packages.map(pkg => pkg.manifest));
    const unmodeledManifests = context.files.filter(file => /(?:^|\/)Cargo\.toml$/.test(file)
      && file !== "Cargo.toml" && !manifests.has(file));
    // Cargo metadata resolves every path dependency (all features, all platforms), so when no local
    // package outside the workspace appears, no member depends on these crates: they are fixtures or
    // excluded crates. Their files stay unmodelled, so changing one keeps the full suite (impact.ts)
    // without blocking changes elsewhere. Otherwise the repository-wide fallback stays.
    // Local path packages that are not workspace members. Inside the repository they are unmodelled
    // boundaries like fixture crates: a change to one keeps the full suite, and dependency edges
    // through them are followed below. Outside the repository their changes are invisible to the diff.
    const localNonMembers = metadata.packages.filter(pkg => !metadata.workspace_members.includes(pkg.id) && (pkg.source === undefined || pkg.source === null));
    const localInside = new Map<string, string>();
    for (const pkg of localNonMembers) {
      const manifest = repositoryPath(root, pkg.manifest_path, known);
      if (manifest && /(?:^|\/)Cargo\.toml$/.test(manifest) && manifest !== "Cargo.toml" && unmodeledManifests.includes(manifest)) localInside.set(pkg.id, manifest);
    }
    const localDependencyOutside = localNonMembers.some(pkg => !localInside.has(pkg.id));
    const unmodeledBoundary = (file: string) => !localDependencyOutside
      && unmodeledManifests.some(manifest => under(file, manifest.slice(0, -"/Cargo.toml".length)));
    if (unmodeledManifests.length && localDependencyOutside) result.blockers.push(`Cargo manifests outside workspace membership require full validation: ${unmodeledManifests.join(", ")}`);
    if (manifests.size !== packages.length) result.blockers.push("Cargo packages share a manifest; ownership is ambiguous");
    const owner = (file: string) => {
      const candidate = packages.find(pkg => under(file, pkg.directory));
      if (!candidate || unmodeledManifests.some(manifest => {
        const boundary = manifest.slice(0, -"/Cargo.toml".length);
        return boundary.length > candidate.directory.length && under(file, boundary);
      })) return undefined;
      return candidate;
    };
    for (const file of context.files.filter(file => file.endsWith(".rs"))) {
      if (!owner(file) && unmodeledBoundary(file)) continue;
      if (!owner(file) || !repositoryPath(root, resolve(root, file), known)) {
        result.blockers.push(`Rust file has no verified Cargo package: ${file}`);
      } else result.sourcePaths.push(file);
    }
    result.rustTestTargets = {};
    const buildScriptCrates = new Set<string>();
    for (const { pkg } of packages) {
      for (const target of pkg.targets) {
        const path = repositoryPath(root, target.src_path, known);
        if (!path || owner(path)?.pkg.id !== pkg.id) {
          result.blockers.push(`Rust target ${pkg.name}/${target.name} has an unavailable, external or differently owned source`);
          continue;
        }
        if (!path.endsWith(".rs")) result.blockers.push(`Cargo target with a non-Rust extension requires full validation: ${path}`);
        if (target.kind.includes("custom-build")) {
          // The build script is the crate's own source; what it reads is modelled below.
          result.sourcePaths.push(path);
          buildScriptCrates.add(pkg.id);
          continue;
        }
        const kind = target.kind.includes("test") ? "test"
          : target.kind.includes("bin") ? "bin"
          : target.kind.includes("example") ? "example"
          : target.kind.includes("bench") ? "bench"
          : target.kind.some(kind => ["lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro"].includes(kind)) ? "lib" : undefined;
        if (!kind) {
          result.blockers.push(`Unsupported Cargo target kind: ${pkg.name}/${target.name}`);
          continue;
        }
        result.sourcePaths.push(path);
        // Cargo's test/doctest flags are authoritative. A crate's lib/bin root
        // represents its unit tests, including #[cfg(test)] modules in other files.
        if ((!target.test && !target.doctest) || !tested.has(pkg.id)) continue;
        if (Object.hasOwn(result.rustTestTargets, path)) {
          result.blockers.push(`Multiple Cargo test targets share a source path: ${path}`);
          continue;
        }
        result.testFiles.push(path);
        result.testPackages[path] = spec(pkg);
        // Plain `cargo test` builds and runs a target with `required-features` only when Cargo enabled
        // those features for its package, and skips it silently otherwise. The planner keeps such a
        // package whole (`-p name`, never `--test name`), so Cargo makes the same decision for the
        // selected command as for the full run: the feature check below gives the package the full
        // run's features.
        const requiredFeatures = target["required-features"]?.length ? [...target["required-features"]].sort() : undefined;
        result.rustTestTargets[path] = { name: target.name, kind, ...(requiredFeatures ? { requiredFeatures } : {}) };
      }
    }
    const moduleTrees = packages.flatMap(({ pkg }) => pkg.targets.map(target => resolvedPath(root, target.src_path)))
      .filter((path): path is string => path !== undefined).map(path => dirname(path) === "." ? "" : dirname(path));
    if (!completeRustInventory(root, known, moduleTrees)) result.blockers.push("Incomplete Rust source inventory or symlinked inputs require full validation");
    // Crate roots, for `#[path]` inside inline modules; directories of `#[path]` modules, checked below.
    const targetRoots = new Set(packages.flatMap(({ pkg }) => pkg.targets.map(target => resolvedPath(root, target.src_path))));
    const pathModuleTrees: string[] = [];
    result.sourcePaths = [...new Set(result.sourcePaths)].sort();
    result.testFiles.sort();
    if (!result.testFiles.length) result.blockers.push("Cargo metadata found no supported test targets");
    const anchors = new Map(packages.map(({ pkg, manifest }) => [pkg.id, manifest]));
    // A parent crate can load Rust modules from a nested package directory
    // without a Cargo dependency declaration. Keep that containment edge rather
    // than assuming deepest ownership proves the parent never reads the child.
    // Manifest edges through which a crate can read another crate's files without depending on it as
    // Rust code: a change compiled only into the other crate's tests still reaches these readers.
    // `test-reads` when only a test target reads them (its root is `from`).
    const readerEdges = new Map<string, "reads" | "test-reads">();
    // Same-crate `#[path]` module edges: the test-only walk follows these itself.
    const pathModuleEdges = new Set<string>();
    const readerEdge = (from: string, to: string, kind: "reads" | "test-reads" = "reads") => {
      if (readerEdges.has(`${from}\0${to}`)) return;
      readerEdges.set(`${from}\0${to}`, kind);
      result.edges.push({ from, to, kind });
    };
    for (const parent of packages) for (const child of packages) {
      if (parent !== child && under(child.manifest, parent.directory)) readerEdge(parent.manifest, child.manifest);
    }
    for (const file of result.sourcePaths) {
      const anchor = owner(file)?.manifest;
      if (anchor && anchor !== file) result.edges.push({ from: anchor, to: file, kind: "import" }, { from: file, to: anchor, kind: "import" });
    }
    // Every in-repository local package that is not a workspace member (a vendored or excluded
    // "bridge" crate) is scanned up front, whether or not a member reaches it. Its build scripts and
    // documentation readers count as readers, as members' do, so a docs change keeps the full suite;
    // code that runs programs turns off crate scoping; and code that could read other crates' files
    // makes the members that reach it depend on every workspace crate (below). What cannot be scanned
    // counts as all three.
    const bridgeOpaque = new Map<string, boolean>();
    for (const [id, manifest] of localInside) {
      const directory = manifest.slice(0, -"/Cargo.toml".length);
      const pkg = localNonMembers.find(candidate => candidate.id === id)!;
      const bridgeRoots = new Set(pkg.targets.map(target => resolvedPath(root, target.src_path)));
      let isOpaque = false;
      for (const target of pkg.targets.filter(target => target.kind.includes("custom-build"))) {
        isOpaque = true;
        (result.rustDocumentationReaders ??= []).push(repositoryPath(root, target.src_path, known) ?? manifest);
      }
      for (const file of context.files.filter(file => file.endsWith(".rs") && under(file, directory))) {
        let scanned: ReturnType<typeof rustInputs>;
        try { scanned = rustInputs(readFileSync(resolve(root, file), "utf8")); } catch { scanned = undefined; }
        if (!scanned) {
          isOpaque = true;
          (result.rustDocumentationReaders ??= []).push(file);
          continue;
        }
        if (scanned.documentation) (result.rustDocumentationReaders ??= []).push(file);
        // `#[path]` is relative to the file's directory, and inside inline modules to their names as
        // well, which is only resolvable from a crate root or mod.rs (as for members, below).
        const modRs = bridgeRoots.has(file) || /(?:^|\/)mod\.rs$/.test(file);
        if (scanned.compiles || scanned.navigates || scanned.climbCalls.length > 0 || scanned.documentation || scanned.paths.length > 0
          || scanned.inputs.some(input => {
            if (input.module?.length && !modRs) return true;
            const base = input.module ? posix.join(dirname(file), ...input.module) : dirname(file);
            const path = repositoryPath(root, resolve(root, base, input.path), known);
            return !path || !under(path, directory);
          })) isOpaque = true;
      }
      bridgeOpaque.set(id, isOpaque);
    }
    // Cargo resolves all target platforms unless --filter-platform is supplied.
    // --all-features below unions optional dependencies too; cfg(feature) code
    // stays crate-granular and does not itself make the graph unsafe.
    const nodes = metadata.resolve?.nodes;
    const packageIds = new Set(metadata.packages.map(pkg => pkg.id));
    if (!Array.isArray(nodes) || nodes.some(node => !object(node) || typeof node.id !== "string"
      || !packageIds.has(node.id) || !strings(node.dependencies) || node.dependencies.some(id => !packageIds.has(id)))
      || new Set(nodes.map(node => node.id)).size !== nodes.length
      || metadata.workspace_members.some(id => !nodes.some(node => node.id === id))) {
      result.blockers.push("Cargo dependency resolution is missing or incomplete; full validation required");
    } else {
      // A member can depend on another member through packages outside the workspace (a local path
      // package that itself depends on a member, or a `[patch]`ed crate). Follow dependencies through
      // non-members until they reach members. An in-repository local package whose own code could
      // read other crates' files (a build script, Cargo or program runs, climbing out of its
      // directory, path literals or includes) makes the member depend on every workspace crate.
      const byId = new Map(nodes.map(node => [node.id, node]));
      const opaque = new Map([...localInside.keys()].map(id => [id, bridgeOpaque.get(id) === true]));
      const opaqueLocal = (id: string) => opaque.get(id) === true;
      for (const node of nodes) {
        const anchor = anchors.get(node.id);
        if (!anchor) continue;
        const reached = new Set<string>();
        let everything = false;
        const seen = new Set<string>([node.id]);
        const pending = [...node.dependencies];
        while (pending.length) {
          const dependency = pending.pop()!;
          if (seen.has(dependency)) continue;
          seen.add(dependency);
          const target = anchors.get(dependency);
          if (target) { reached.add(target); continue; }
          if (opaqueLocal(dependency)) everything = true;
          pending.push(...(byId.get(dependency)?.dependencies ?? []));
        }
        // Members reached through dependencies are code this crate builds, whatever else the bridge reads.
        reached.delete(anchor);
        for (const target of reached) result.edges.push({ from: anchor, to: target, kind: "import" });
        if (everything) for (const other of packages) if (other.manifest !== anchor) readerEdge(anchor, other.manifest);
      }
    }
    // Registry and Git dependencies are locked and immutable unless Cargo.lock changes, and a
    // Cargo.lock change selects the crates whose resolved closure it changed (cargo-lockfile.ts, #445). Their build scripts and procedural macros run the same
    // code for the selected and the full invocation; anything they read from this repository outside
    // modelled Rust sources is a changed path that keeps the full suite. A local path dependency that
    // is not a workspace member and lives outside the repository can change without the diff showing it,
    // so it still blocks the repository; one inside the repository is an unmodelled boundary (above).
    const localOutside = localNonMembers.filter(pkg => !localInside.has(pkg.id));
    if (localOutside.length) {
      result.blockers.push(`Local Cargo path dependencies outside the workspace require full validation: ${localOutside.map(pkg => pkg.name).sort().join(", ")}`);
    }
    // A workspace crate's build script can read any file. Its own source and every non-Rust input
    // are already full-suite changes; what remains is another crate's Rust source or manifest, so
    // such a crate depends on every workspace crate: it and its dependents run for any Rust change,
    // while crates without build scripts still narrow.
    const scans = new Map(result.sourcePaths.filter(path => path.endsWith(".rs") && owner(path))
      .map(path => [path, rustSourceInputs(readFileSync(resolve(root, path), "utf8"))] as const));
    // A build script that declares its inputs (`cargo::rerun-if-changed=`) reads what it declares: Cargo
    // itself reruns it only when those change. What it names is then modelled like any other source's
    // path literals below, and its climbs out of the crate are not followed (Storytold: crates/text's
    // build script resolves CRAFT_FONTS_DIR from the repository root). One that declares nothing reads any file.
    const declaringBuildScripts = new Set(packages.flatMap(({ pkg }) => pkg.targets.filter(target => target.kind.includes("custom-build"))
      .map(target => repositoryPath(root, target.src_path, known)).filter((path): path is string => path !== undefined && scans.get(path)?.declaresInputs === true)));
    // A build script that declares nothing can read any file, documentation included; one that declares its
    // inputs reads what it names, scoped below like any other source.
    for (const path of result.sourcePaths) if (path.endsWith("build.rs") && !declaringBuildScripts.has(path) && packages.some(({ pkg }) => pkg.targets.some(target => target.kind.includes("custom-build") && repositoryPath(root, target.src_path, known) === path))) (result.rustDocumentationReaders ??= []).push(path);
    for (const id of buildScriptCrates) {
      const anchor = anchors.get(id)!;
      const script = packages.find(({ pkg }) => pkg.id === id)!.pkg.targets.filter(target => target.kind.includes("custom-build"))
        .map(target => repositoryPath(root, target.src_path, known));
      if (script.length && script.every(path => path !== undefined && declaringBuildScripts.has(path))) continue;
      for (const other of packages) if (other.manifest !== anchor) readerEdge(anchor, other.manifest);
    }
    // Functions of each crate that start from the crate's location, closed over calls within the crate.
    const anchorClosure = (files: ReadonlyArray<NonNullable<ReturnType<typeof rustInputs>>>) => {
      const anchored = new Set(files.flatMap(scan => scan.anchorFunctions));
      const calls = new Map<string, Set<string>>();
      for (const scan of files) for (const [name, called] of Object.entries(scan.functionCalls)) calls.set(name, new Set([...(calls.get(name) ?? []), ...called]));
      for (let changed = true; changed;) {
        changed = false;
        for (const [name, called] of calls) if (!anchored.has(name) && [...called].some(call => anchored.has(call))) { anchored.add(name); changed = true; }
      }
      return anchored;
    };
    const crateAnchorFunctions = new Map<string, Set<string>>();
    for (const { pkg } of packages) {
      crateAnchorFunctions.set(pkg.id, anchorClosure([...scans].filter(([path, scan]) => scan && owner(path)?.pkg.id === pkg.id).map(([, scan]) => scan!)));
    }
    // Code that runs Cargo or rustc can build any workspace crate; a literal path can reach another
    // crate's sources at run or build time (relative to the crate, as under `cargo test`, or to the
    // file). Code that climbs out of its crate in code can reach any crate, like code that compiles.
    // Model these as dependencies of this crate instead of blocking the repository.
    const readsOf = (source: string, scanned: NonNullable<ReturnType<typeof rustInputs>>, anchorFunctions: ReadonlySet<string>) => {
      const sourceOwner = owner(source)!;
      const reached = new Set<string>();
      const climbs = !declaringBuildScripts.has(source) && (scanned.navigates || [...scanned.climbCalls, ...scanned.climbStores].some(call => anchorFunctions.has(call)));
      if (scanned.compiles || climbs) for (const other of packages) reached.add(other.manifest);
      for (const literal of scanned.paths) {
        const clean = literal.replace(/\\/g, "/").replace(/^(?:[A-Za-z]:)?\/+/, "");
        const glob = clean.search(/[*?[{]/);
        const prefix = glob < 0 ? clean : clean.slice(0, clean.lastIndexOf("/", glob) + 1);
        // Also from the workspace root: rustc and proc macros run there, and `[env]` paths such as
        // CARGO_WORKSPACE_DIR start there. From the root, only a path below it names a crate.
        const bases = [sourceOwner.directory, dirname(source) === "." ? "" : dirname(source)];
        for (const [index, base] of [...bases, ""].entries()) {
          const joined = posix.normalize(posix.join(base || ".", prefix || "."));
          if (joined === ".." || joined.startsWith("../")) continue;
          const rel = joined === "." ? "" : joined.replace(/\/+$/, "");
          if (index === bases.length && !rel) continue;
          const inside = rel ? owner(rel) ?? owner(`${rel}/`) : packages.find(pkg => pkg.directory === "");
          if (inside) reached.add(inside.manifest);
          for (const other of packages) if (other.directory && (rel === "" || under(other.directory, rel) || other.directory === rel)) reached.add(other.manifest);
        }
      }
      reached.delete(sourceOwner.manifest);
      return reached;
    };
    // A non-exported macro is called only inside its crate, under its own name unless a `use` renames it.
    // Checking every workspace file is coarser than its scope and never misses a call.
    const outDirMacroSafe = (name: string) => [...scans.values()].every(scan => !scan || (scan.macroCalls[name] !== false && !scan.uses.includes(name)));
    // A Rust file another crate compiles in (`#[path]`, `include!`) is compiled there: its `use`, features
    // and cfgs resolve against the borrowing crate, not its owner. When the file reads nothing, runs nothing,
    // climbs nowhere and declares no file modules, the borrower depends on that file alone, and the file
    // no longer stands for its owner's manifest (VectorCraft: crates/affinity's tests compile
    // xtask/src/sha256.rs, and xtask reads the whole repository). Anything else keeps the whole-crate edge (#413).
    const selfContained = (path: string) => {
      const scan = scans.get(path);
      if (!scan || scan.compiles || scan.navigates || scan.documentation || scan.climbCalls.length || scan.paths.length || scan.inputs.length) return false;
      try {
        const tokens = rustTokens(readFileSync(resolve(root, path), "utf8"));
        if (!tokens) return false;
        const modules = rustFileModules(tokens);
        return !modules.unclear && !modules.modules.length;
      } catch { return false; }
    };
    // A module file below an unmodelled Cargo boundary (a cargo-fuzz package with its own `[workspace]`)
    // that a crate compiles in with `#[path]`. No package owns it, so changing it keeps the full suite
    // (impact.ts), and the borrowing crate is modelled without it. That holds only when the file adds
    // nothing to what the crate reads, runs or includes, and declares no file modules of its own
    // (VectorCraft: crates/freehand's tests compile crates/freehand/fuzz/fuzz_targets/read.rs).
    const inertBoundaryModule = (path: string, borrower: CargoPackage) => {
      if (!path.endsWith(".rs") || owner(path) || !unmodeledBoundary(path)
        || [...localInside.values()].some(manifest => under(path, dirname(manifest)))) return false;
      try {
        const text = readFileSync(resolve(root, path), "utf8");
        const tokens = rustTokens(text);
        const scan = rustSourceInputs(text);
        if (!tokens || !scan) return false;
        const modules = rustFileModules(tokens);
        if (modules.unclear || modules.modules.length) return false;
        if (scan.compiles || scan.navigates || scan.documentation || scan.climbCalls.length || scan.paths.length || scan.inputs.length) return false;
        // A bare word can still name a tracked file or directory.
        const names = new Set([...known].flatMap(file => file.split("/")));
        if (scan.words.some(word => names.has(word))) return false;
        // Its functions could hand the crate a path to climb from, or its macro calls name generated code.
        const anchorFunctions = crateAnchorFunctions.get(borrower.id)!;
        if (scan.anchorFunctions.length || scan.climbStores.some(store => anchorFunctions.has(store)) || Object.values(scan.functionCalls).some(calls => calls.some(call => anchorFunctions.has(call)))) return false;
        return !buildScriptCrates.has(borrower.id) || Object.values(scan.macroCalls).every(Boolean);
      } catch { return false; }
    };
    const borrowedFiles = new Set<string>();
    // Crates each source reads, applied once test-only sources are known.
    const sourceReads: Array<{ source: string; manifests: Set<string> }> = [];
    // Data a source embeds (`include_str!`, `include_bytes!`), checked once test-only code is known.
    const dataIncludes: Array<{ source: string; path: string; literal: string; doctest: boolean }> = [];
    // Documentation a source may read at run time (README, docs): scoped to that source's crate below.
    const docReads: Array<{ source: string; names: string[]; walk: boolean }> = [];
    for (const [source, scanned] of scans) {
      const sourceOwner = owner(source)!;
      if (scanned === undefined) {
        result.blockers.push(`Rust computed includes or path attributes require full validation: ${source}`);
        continue;
      }
      if (scanned.docNames.length > 0 || scanned.docWalk) docReads.push({ source, names: scanned.docNames, walk: scanned.docWalk });
      const reached = readsOf(source, scanned, crateAnchorFunctions.get(sourceOwner.pkg.id)!);
      if (reached.size) sourceReads.push({ source, manifests: reached });
      for (const input of scanned.inputs) {
        // Only the package's own build script writes its OUT_DIR. Build-script crates already depend
        // on every workspace crate and read no unmodelled file without a full run, so what they generate
        // adds no edge. Without a build script, or in a doctest, the path stays unknown (#414).
        if (input.outDir) {
          if (input.doctest || !buildScriptCrates.has(sourceOwner.pkg.id) || (input.macro !== undefined && !outDirMacroSafe(input.macro))) result.blockers.push(`Rust computed includes or path attributes require full validation: ${source}`);
          continue;
        }
        // A `#[path]` is relative to the file's directory; inside inline modules, also to their
        // names, below the file's stem unless it is a crate root or mod.rs.
        const modRs = targetRoots.has(source) || /(?:^|\/)mod\.rs$/.test(source);
        if (input.module?.length && !modRs) {
          result.blockers.push(`Rust computed includes or path attributes require full validation: ${source}`);
          continue;
        }
        const base = input.module ? posix.join(dirname(source), ...input.module) : dirname(source);
        const path = repositoryPath(root, resolve(root, base, input.path), known);
        // Rust code (`include!`, `#[path]`) from another workspace crate compiles into this crate too,
        // with whatever modules it declares below its own directory. This crate then depends on that
        // whole crate, so a change anywhere in it runs both (#413: Storytold shares CLI helpers, test
        // support and conformance checks this way). From a doctest, or from outside every crate, it stays a blocker.
        const pathOwner = path ? owner(path) : undefined;
        if (path?.endsWith(".rs") && pathOwner && pathOwner.pkg.id !== sourceOwner.pkg.id && (input.code || input.module) && !input.doctest) {
          if (selfContained(path)) borrowedFiles.add(path);
          else result.edges.push({ from: sourceOwner.manifest, to: pathOwner.manifest, kind: "import" });
          result.edges.push({ from: source, to: path, kind: "import" });
          continue;
        }
        if (path && input.module && !input.doctest && inertBoundaryModule(path, sourceOwner.pkg)) continue;
        // Data (`include_str!`, `include_bytes!`) of a tracked file anywhere in the repository is an
        // asset of the including source: Cargo rebuilds the crate when it changes, and so does
        // selection. Storytold embeds shared `assets/icons` and `assets/fonts` this way (#412).
        if (!path || ((input.code || input.module || input.doctest) && pathOwner?.pkg.id !== sourceOwner.pkg.id)) {
          result.blockers.push(`Rust include outside its crate or unavailable requires full validation: ${source}`);
          continue;
        }
        if (input.code && !path.endsWith(".rs")) {
          result.blockers.push(`Rust include code with a non-Rust extension requires full validation: ${source}`);
          continue;
        }
        if (input.module) {
          // Module source of the same crate: already a source of it. What it declares is looked up
          // from its own directory, so that tree must be complete too.
          pathModuleTrees.push(dirname(path) === "." ? "" : dirname(path));
          result.edges.push({ from: source, to: path, kind: "import" });
          pathModuleEdges.add(`${source}\0${path}`);
          continue;
        }
        if (!result.sourcePaths.includes(path)) result.assetPaths.push(path);
        result.edges.push({ from: source, to: path, kind: "asset" });
        dataIncludes.push({ source, path, literal: input.path, doctest: input.doctest === true });
      }
    }
    if (borrowedFiles.size) result.edges = result.edges.filter(edge => !(borrowedFiles.has(edge.from) && edge.to === owner(edge.from)?.manifest));
    if (pathModuleTrees.length && !completeRustInventory(root, known, pathModuleTrees)) result.blockers.push("Incomplete Rust source inventory or symlinked inputs require full validation");
    result.assetPaths = [...new Set(result.assetPaths)].sort();
    result.rustCrateDirectories = [...new Set(packages.map(({ directory }) => directory))].sort();
    // Cargo.lock names a local package `name version`; two members alike leave the key out, so a change
    // to either keeps the full suite (#445).
    const lockKeys = new Map<string, string[]>();
    for (const { pkg, manifest } of packages) if (pkg.version) (lockKeys.get(`${pkg.name} ${pkg.version}`) ?? lockKeys.set(`${pkg.name} ${pkg.version}`, []).get(`${pkg.name} ${pkg.version}`)!).push(manifest);
    // Sources that may read the root Cargo.lock or Cargo.toml as data (a pin check in xtask): a modelled
    // change to either selects them as well as the crates whose dependencies moved.
    const rootReaders: Record<string, string[]> = { "Cargo.lock": [], "Cargo.toml": [] };
    for (const [source, scanned] of scans) {
      if (!scanned) { rootReaders["Cargo.lock"]!.push(source); rootReaders["Cargo.toml"]!.push(source); continue; }
      const names = scanned.words.map(word => word.replace(/\\/g, "/"));
      if (names.some(name => /(?:^|\/)Cargo\.lock$/.test(name))) rootReaders["Cargo.lock"]!.push(source);
      if (names.some(name => name === "Cargo.toml" || /^(?:\.{1,2}\/)*\.\.\/Cargo\.toml$|^\/Cargo\.toml$/.test(name))) rootReaders["Cargo.toml"]!.push(source);
    }
    result.rustRootFileReaders = rootReaders;
    result.rustLockPackages = Object.fromEntries([...lockKeys].filter(([, manifests]) => manifests.length === 1).map(([key, [manifest]]) => [key, manifest!]));
    const { testOnly, testCompilers } = rustTestOnlyFiles(root, known, packages, result.rustTestTargets, result.edges, new Set(result.assetPaths), pathModuleEdges);
    // What a source compiled only into test targets reads can change only those tests: no other code
    // builds it (Storytold: ui-egui's i18n unit test walks the repository, and neither ui-egui's
    // dependents nor its integration tests run it). Any other source reads for its whole crate, except
    // what only its `#[test]` and `#[cfg(test)]` items read: that reaches the test targets compiling the
    // file. Its library code is judged against the functions of the crate's library code alone, since
    // test functions do not exist outside a test build (Storytold: ui-egui test helpers sharing a name
    // with library functions made those look like they start at the crate).
    const libraryScans = new Map<string, ReturnType<typeof rustInputs>>();
    const libraryScan = (path: string) => {
      if (!libraryScans.has(path)) {
        let scan: ReturnType<typeof rustInputs>;
        try { scan = rustSourceInputs(readFileSync(resolve(root, path), "utf8"), { library: true }); } catch { scan = undefined; }
        libraryScans.set(path, scan);
      }
      return libraryScans.get(path);
    };
    const libraryAnchors = new Map<string, Set<string> | undefined>();
    const libraryAnchorsOf = (id: string) => {
      if (!libraryAnchors.has(id)) {
        // A file whose library code cannot be told apart counts with its test code.
        const files = [...scans.keys()].filter(path => owner(path)?.pkg.id === id && !testOnly[path]).map(path => libraryScan(path) ?? scans.get(path));
        libraryAnchors.set(id, files.every(scan => scan !== undefined) ? anchorClosure(files as Array<NonNullable<ReturnType<typeof rustInputs>>>) : undefined);
      }
      return libraryAnchors.get(id);
    };
    for (const { source, manifests } of sourceReads) {
      const sourceOwner = owner(source)!;
      const only = testOnly[source]?.tests;
      if (only) {
        for (const manifest of manifests) for (const test of only) readerEdge(test, manifest, "test-reads");
        continue;
      }
      const tests = testCompilers[source] ?? [];
      const library = tests.length ? libraryScan(source) : undefined;
      const anchorsOfLibrary = library && libraryAnchorsOf(sourceOwner.pkg.id);
      const libraryReads = library && anchorsOfLibrary ? readsOf(source, library, anchorsOfLibrary) : manifests;
      for (const manifest of manifests) {
        if (libraryReads.has(manifest)) readerEdge(sourceOwner.manifest, manifest);
        else for (const test of tests) readerEdge(test, manifest, "test-reads");
      }
    }
    // Data only test code embeds changes only the test targets compiling that code (Storytold: ui-egui's
    // unsaved.rs tests embed docs/mcp.md, which selected every ui-egui test and the apps).
    const testEmbeds = new Set<string>();
    for (const { source, path, literal, doctest } of dataIncludes) {
      if (doctest) continue;
      let tests = testOnly[source]?.tests;
      if (!tests && testCompilers[source]?.length) {
        const library = libraryScan(source);
        if (library && !library.inputs.some(input => !input.code && !input.module && input.path === literal)) tests = testCompilers[source];
      }
      if (!tests?.length) continue;
      testEmbeds.add(`${source}\0${path}`);
      for (const test of tests) readerEdge(test, path, "test-reads");
    }
    if (testEmbeds.size) result.edges = result.edges.filter(edge => !(edge.kind === "asset" && testEmbeds.has(`${edge.from}\0${edge.to}`)));
    // Documentation a source reads at run time changes only what that source's crate tests (Storytold: a
    // docs change ran the full VectorCraft suite because 62 sources mentioned a docs path or the word
    // `doc`). A file name matches tracked files by path suffix; a directory, a bare `md` extension or a
    // climb out of the crate may reach any documentation file. A test-only source reaches its test targets.
    if (docReads.length) {
      const documentationFiles = [...known].filter(path => /\.(?:mdx?|adoc|asciidoc)$/i.test(path) || /^(?:docs|documentation)\//i.test(path));
      const docAssets = new Set<string>();
      for (const { source, names, walk } of docReads) {
        const files = new Set(walk ? documentationFiles : []);
        for (const name of names) for (const path of known) if (path === name || path.endsWith(`/${name}`)) files.add(path);
        let tests = testOnly[source]?.tests;
        if (!tests && testCompilers[source]?.length) {
          const library = libraryScan(source);
          if (library && !library.documentation) tests = testCompilers[source];
        }
        for (const path of files) {
          if (result.sourcePaths.includes(path)) continue;
          docAssets.add(path);
          if (tests?.length) for (const test of tests) readerEdge(test, path, "test-reads");
          else result.edges.push({ from: source, to: path, kind: "asset" });
        }
      }
      result.assetPaths = [...new Set([...result.assetPaths, ...docAssets])].sort();
    }
    // #463 (Storytold, PhotoCraft packaging scripts): a file outside every Cargo package (any tracked
    // Cargo.toml, member or not) is never compiled, and Cargo never runs it. Rust sees it only by
    // reading it, so it changes what the sources that name it test: by its path or a path suffix, a
    // directory above it, its file name, or its top-level directory (paths joined from parts). Those
    // become asset edges like the docs reads above. One no source names selects no Rust tests
    // (impact.ts); `rustManifestDirectories` tells impact.ts which files this covers. Accepted risk,
    // as for docs: code that climbs or walks to a file without naming any part of its path.
    const manifestDirectories = [...new Set([...known].filter(path => /(?:^|\/)Cargo\.toml$/.test(path) && path !== "Cargo.toml").map(path => dirname(path)))];
    if (!packages.some(({ directory }) => directory === "")) {
      result.rustManifestDirectories = manifestDirectories.sort();
      const outside = [...known].filter(path => outsideRustPackages(path, manifestDirectories) && !result.assetPaths.includes(path));
      const byName = new Map<string, string[]>(), byTop = new Map<string, string[]>();
      for (const path of outside) {
        const name = path.slice(path.lastIndexOf("/") + 1), top = path.slice(0, path.indexOf("/"));
        (byName.get(name) ?? byName.set(name, []).get(name)!).push(path);
        (byTop.get(top) ?? byTop.set(top, []).get(top)!).push(path);
      }
      const named = new Set<string>();
      for (const [source, scanned] of scans) {
        if (!scanned) continue;
        const files = new Set<string>();
        for (const word of scanned.words) {
          const clean = word.replace(/\\/g, "/").split(/[*?[{]/)[0]!.replace(/^(?:\.{1,2}\/+)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
          if (!clean || clean === "." || clean === "..") continue;
          if (clean.includes("/")) {
            for (const path of outside) if (path === clean || path.endsWith(`/${clean}`) || path.startsWith(`${clean}/`) || path.includes(`/${clean}/`)) files.add(path);
          } else {
            for (const path of byName.get(clean) ?? []) files.add(path);
            for (const path of byTop.get(clean) ?? []) files.add(path);
          }
        }
        const tests = testOnly[source]?.tests;
        for (const path of files) {
          named.add(path);
          if (tests?.length) for (const test of tests) readerEdge(test, path, "test-reads");
          else result.edges.push({ from: source, to: path, kind: "asset" });
        }
      }
      result.assetPaths = [...new Set([...result.assetPaths, ...named])].sort();
    }
    const readersInto = new Map<string, Array<{ from: string; kind: "reads" | "test-reads" }>>();
    for (const [key, kind] of readerEdges) {
      const [from, to] = key.split("\0") as [string, string];
      (readersInto.get(to) ?? readersInto.set(to, []).get(to)!).push({ from, kind });
    }
    result.rustTestOnlyFiles = Object.fromEntries(Object.entries(testOnly).map(([file, { tests, manifests }]) => {
      const into = manifests.flatMap(manifest => readersInto.get(manifest) ?? []);
      const readers = [...new Set(into.filter(edge => edge.kind === "reads").map(edge => edge.from))].filter(reader => !manifests.includes(reader)).sort();
      const readerTests = [...new Set(into.filter(edge => edge.kind === "test-reads").map(edge => edge.from))].filter(test => !tests.includes(test)).sort();
      return [file, readerTests.length ? { tests, readers, readerTests } : { tests, readers }];
    }));
    // Selective commands must give every package the features the full invocation gives it. Cargo
    // resolves each tested crate alone and with its dependents (what a change to it selects); the
    // planner checks each selected set against those units.
    if (!cargoFeaturesVary(metadata)) result.rustFeatureCoverage = { deficits: {}, units: [] };
    else {
      const testedNames = packages.filter(({ pkg }) => tested.has(pkg.id)).map(({ pkg }) => spec(pkg));
      const dependents = new Map<string, string[]>();
      for (const edge of result.edges) {
        if (edge.from.endsWith("Cargo.toml") && edge.to.endsWith("Cargo.toml") && edge.from !== edge.to) {
          dependents.set(edge.to, [...(dependents.get(edge.to) ?? []), edge.from]);
        }
      }
      const byManifest = new Map(packages.map(({ pkg, manifest }) => [manifest, spec(pkg)]));
      const units = new Map<string, string[]>();
      for (const { pkg, manifest } of packages) {
        if (tested.has(pkg.id)) units.set(spec(pkg), [spec(pkg)]);
        const seen = new Set([manifest]); const pending = [manifest];
        while (pending.length) for (const next of dependents.get(pending.pop()!) ?? []) if (!seen.has(next)) { seen.add(next); pending.push(next); }
        const closure = [...seen].map(path => byManifest.get(path)).filter((name): name is string => name !== undefined && testedNames.includes(name)).sort();
        if (closure.length) units.set(closure.join(" "), closure);
      }
      const evidence = resolveFeatures?.([...units.values()]);
      const coverage = evidence && rustFeatureCoverage(evidence, testedNames);
      if (coverage) result.rustFeatureCoverage = coverage;
      else result.blockers.push("Cargo feature resolution is unavailable; full validation required");
    }
  } catch {
    result.blockers.push("Invalid or incomplete Cargo metadata requires full validation");
  }
  return result;
}

/** Ask Cargo how it resolves features for the full invocation and for sets of tested crates.
 * Read-only and offline like `cargo metadata`; any failure leaves the evidence missing. */
function cargoFeatureResolver(repoPath: string): CargoFeatureResolver {
  return (units) => {
    if (units.length > 400) return undefined;
    try {
      const tree = (extra: string[]) => execFileSync("cargo", [...CARGO_TREE_ARGS, ...extra], {
        cwd: repoPath, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
        windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, RUSTUP_AUTO_INSTALL: "0" },
      });
      return { workspace: tree([]), units: units.map(crates => ({ crates, tree: tree(crates.flatMap(name => ["-p", name])) })) };
    } catch { return undefined; }
  };
}

/** Configuration keys that change how crates are compiled, which code is compiled or what runs the
 * tests. Aliases, registries, network, terminal, `[env]` and target-dir settings apply equally to
 * the selected and the full invocation, so they do not block. */
const BUILD_KEYS = new Set(["rustflags", "rustdocflags", "target", "rustc", "rustdoc", "rustc-wrapper", "rustc-workspace-wrapper"]);
const COMPILER_ENVIRONMENT = /^(?:RUSTFLAGS|RUSTDOCFLAGS|CARGO_ENCODED_RUST(?:DOC)?FLAGS|CARGO_BUILD_RUST(?:DOC)?FLAGS|CARGO_BUILD_TARGET|RUSTC|RUSTDOC|RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|CARGO_BUILD_RUSTC(?:_WRAPPER|_WORKSPACE_WRAPPER)?|CARGO_BUILD_RUSTDOC|CARGO_TARGET_.+_(?:RUNNER|RUSTFLAGS))$/;

/** The platform plain `cargo test` builds for: rustc's host triple and its `cfg` values. `build.target`
 * and `CARGO_BUILD_TARGET` block on their own, so without them the host is the only target. */
export interface RustHost { triple: string; cfg: ReadonlySet<string> }

/** Ask the toolchain Cargo would use here (rustup honours rust-toolchain files in `repoPath`). */
export function rustHost(repoPath: string): RustHost | undefined {
  const rustc = (args: string[]) => execFileSync("rustc", args, {
    cwd: repoPath, encoding: "utf8", timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, RUSTUP_AUTO_INSTALL: "0" },
  });
  try {
    const triple = /^host:\s*(\S+)\s*$/m.exec(rustc(["-vV"]))?.[1];
    if (!triple) return undefined;
    return { triple, cfg: new Set(rustc(["--print", "cfg"]).split(/\r?\n/).map(line => line.trim()).filter(Boolean)) };
  } catch { return undefined; }
}

/** Evaluate a Cargo `cfg(...)` target spec against the host. `undefined` when the syntax is not the
 * plain `all`/`any`/`not`/`name`/`name = "value"` grammar, so the caller keeps the stanza. */
export function cfgMatches(spec: string, host: RustHost): boolean | undefined {
  const tokens = spec.match(/[A-Za-z_][A-Za-z0-9_]*|"(?:[^"\\]|\\.)*"|[(),=]|\S/g) ?? [];
  let i = 0;
  const predicate = (): boolean | undefined => {
    const name = tokens[i++];
    if (!name || !/^[A-Za-z_]/.test(name)) return undefined;
    if (tokens[i] === "(" && ["all", "any", "not"].includes(name)) {
      i++;
      const values: boolean[] = [];
      while (tokens[i] !== ")") {
        const value = predicate();
        if (value === undefined) return undefined;
        values.push(value);
        if (tokens[i] === ",") i++;
        else if (tokens[i] !== ")") return undefined;
      }
      i++;
      if (name === "not") return values.length === 1 ? !values[0] : undefined;
      return name === "all" ? values.every(Boolean) : values.some(Boolean);
    }
    if (tokens[i] === "=") {
      const value = tokens[i + 1];
      if (!value?.startsWith('"')) return undefined;
      i += 2;
      return host.cfg.has(`${name}=${value}`);
    }
    return host.cfg.has(name);
  };
  if (tokens[i++] !== "cfg" || tokens[i++] !== "(") return undefined;
  const result = predicate();
  return tokens[i] === ")" && i === tokens.length - 1 ? result : undefined;
}

/** Whether a `[target.<spec>]` stanza can apply to the host: a triple other than the host's, or a
 * `cfg(...)` the host does not satisfy, cannot. An unknown host or unreadable spec can. */
function targetApplies(spec: string, host: RustHost | undefined): boolean {
  if (!host) return true;
  return spec.startsWith("cfg(") ? cfgMatches(spec, host) !== false : spec === host.triple;
}

/** Split a TOML dotted key (`"build".rustflags`, `target.'cfg(windows)'`) into its parts. */
function tomlKeyPath(key: string): string[] | undefined {
  const parts: string[] = [];
  const pattern = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  let match: RegExpExecArray | null;
  while (pattern.lastIndex < key.length && (match = pattern.exec(key))) {
    parts.push(match[1] ?? match[2] ?? match[3]!);
    if (!match[4]) return pattern.lastIndex === key.length ? parts : undefined;
  }
  return pattern.lastIndex === key.length && parts.length ? parts : undefined;
}

/** Does this Cargo configuration change how the host builds or runs tests? Read as TOML tables and
 * dotted keys, so the same key bare, quoted (`"build".rustflags`) or as an inline table
 * (`build = { rustflags = [...] }`) is caught. A `[target.<spec>]` stanza for another platform
 * (WASM SIMD flags, MSVC linker flags) cannot reach a host build and does not block (#412).
 * Anything this reader cannot follow (multi-line strings, a malformed line) blocks. */
export function cargoConfigChangesBuild(text: string, host: RustHost | undefined): boolean {
  // A table header opens a table; only `[target...]`, `[patch...]` and `[unstable...]` change the build by existing.
  const headerBlocks = ([head, second]: string[]): boolean =>
    head === "target" ? second === undefined || targetApplies(second, host) : head === "patch" || head === "unstable";
  // A key, with its table's path in front. `build = { ... }` is a whole inline table.
  const blocks = (path: string[]): boolean => {
    const [head, second] = path;
    if (head === "target") return second === undefined || targetApplies(second, host);
    if (head === "patch" || head === "unstable") return true;
    if (head === "build") return second === undefined || BUILD_KEYS.has(second);
    if (path.length === 1 && (head === "paths" || head === "include")) return true;
    return BUILD_KEYS.has(path[path.length - 1]!);
  };
  let table: string[] = [];
  let depth = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (/"""|'''/.test(raw)) return true;
    // Strings may hold `#` and brackets; drop them before counting brackets or comments.
    const line = raw.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""').replace(/#.*$/, "").trim();
    if (depth > 0) {
      depth += (line.match(/[[{]/g)?.length ?? 0) - (line.match(/[\]}]/g)?.length ?? 0);
      continue;
    }
    if (!line) continue;
    // The line without a trailing comment outside quotes.
    const bare = raw.replace(/^((?:[^"'#]|"(?:[^"\\]|\\.)*"|'[^']*')*)#.*$/, "$1").trim();
    if (line.startsWith("[")) {
      const header = /^\[\[?(.+?)\]\]?$/.exec(bare);
      const path = header && tomlKeyPath(header[1]!);
      if (!path || headerBlocks(path)) return true;
      table = path;
      continue;
    }
    const equals = bare.search(/=(?=(?:[^"']|"(?:[^"\\]|\\.)*"|'[^']*')*$)/);
    if (equals < 0) return true;
    const key = tomlKeyPath(bare.slice(0, equals));
    if (!key || blocks([...table, ...key])) return true;
    depth = (line.match(/[[{]/g)?.length ?? 0) - (line.match(/[\]}]/g)?.length ?? 0);
  }
  return false;
}

function changesBuild(path: string, host: RustHost | undefined): boolean {
  try { return cargoConfigChangesBuild(readFileSync(path, "utf8"), host); }
  catch { return existsSync(path); }
}

/** Compiler environment Cargo applies to the host build. `CARGO_TARGET_<TRIPLE>_*` for another
 * triple (set for a Windows or WASM job) cannot reach it. */
export function compilerEnvironmentApplies(key: string, host: RustHost | undefined): boolean {
  if (!COMPILER_ENVIRONMENT.test(key)) return false;
  const triple = /^CARGO_TARGET_(.+)_(?:RUNNER|RUSTFLAGS)$/.exec(key)?.[1];
  return !triple || !host || triple === host.triple.toUpperCase().replace(/[-.]/g, "_");
}

/** Every configuration file Cargo reads for a command run at the repository root: the root and each
 * parent directory's `.cargo/config(.toml)`, then `$CARGO_HOME/config(.toml)`. */
function cargoConfigLocations(repoPath: string): string[] {
  const directories: string[] = [];
  let directory = resolve(repoPath);
  try { directory = realpathSync(directory); } catch { /* metadata reports the missing root */ }
  for (;;) {
    directories.push(resolve(directory, ".cargo"));
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  directories.push(process.env.CARGO_HOME || resolve(homedir(), ".cargo"));
  return directories.flatMap(home => [resolve(home, "config"), resolve(home, "config.toml")]).filter(path => existsSync(path));
}

/** Build files outside a nested Cargo root that may build or run it when they name its directory. */
const CARGO_NAMER_FILE = /(?:^|\/)(?:package\.json|setup\.py|setup\.cfg|pyproject\.toml|noxfile\.py|tox\.ini|MANIFEST\.in|[Mm]akefile|GNUmakefile|[^/]+\.mk|\.?[Jj]ustfile|CMakeLists\.txt|build\.gradle(?:\.kts)?|turbo\.json|nx\.json|project\.json|Taskfile\.ya?ml)$/;
/** Configuration Cargo or rustup reads from a parent directory of the crate it builds. */
const CARGO_PARENT_CONFIG = /^(?:(.*)\/)?(?:\.cargo\/config(?:\.toml)?|rust-toolchain(?:\.toml)?)$/;

/**
 * #363/#377 (QM's desktop/desk, Scalar, Langfuse's four crates, vLLM's rust/ workspace): without a root
 * Cargo.toml, every Rust file inside a nested Cargo root (the top-most Cargo.toml of a directory tree; a
 * crate below it, such as a vendored one, belongs to it) is confined to that root. Rust is not modelled
 * there: a change that reaches the root's directory falls back, and the rest of the repository is planned
 * by the other adapters as if the crate were absent (as for Go modules without a root go.mod).
 * The scope also covers what the crate can read or be built by, conservatively:
 * - a string literal in its Cargo.toml or Rust files with a `..` segment (a path dependency, an
 *   `include_str!`, a build script reading a sibling folder) adds the directory it names outside the root,
 *   resolved from the file and from its manifest directory; one at or above the repository root makes the
 *   root's blocker repository-wide;
 * - a build file outside the root that names its directory (a package.json script running `napi build` or
 *   `cargo build --manifest-path`, a setup.py building a pyo3 extension) and Cargo configuration or a
 *   toolchain file in a parent directory reach it when they change;
 * - code importing a binding package inside the root reaches it through the dependency graph.
 * #565: a stray `.rs` file outside every nested Cargo root (even a non-Rust file whose name ends in `.rs`,
 * such as `contributors/emails/name@example.rs`) is confined to its own directory, as unmodelled files of
 * other languages are (3125938): a change to that file or reaching its directory falls back, while the rest
 * of the repository is planned as usual. As for nested Cargo roots, a string literal with a `..` segment in
 * a stray `.rs` file (such as `include_str!("../src/a.ts")`) widens its scope to the directories it names
 * outside its own directory (resolved from the file's directory; at or above the repository root makes it
 * repository-wide). A stray `.rs` file at the repository root or under `.github/` stays repository-wide
 * (returns undefined, keeping `Rust support requires a root Cargo.toml`), matching root-level and `.github/`
 * files of other languages.
 * Accepted gap: a binding built into a directory outside the root (a napi `.node` copied elsewhere) whose
 * loader is not a source file there, and that no build file names, is not traced.
 */
function collectRustEscapingDirectories(
  repoPath: string,
  file: string,
  bases: string[],
  ownScope: string,
  fileSet: Set<string>,
  directories: Set<string>,
): void {
  let text: string;
  try { text = readFileSync(resolve(repoPath, file), "utf8"); }
  catch { directories.add(""); return; }
  if (!text.includes("..")) return;
  for (const match of text.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) {
    // Path-like tokens of the literal (`cargo:rerun-if-changed=../x` names `../x`) with a `..` segment.
    for (const token of match[1]!.replace(/\\\\/g, "/").split(/[\s=:;,'()]+/)) {
      const relativePath = token.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!/(?:^|\/)\.\.(?:\/|$)/.test(relativePath)) continue;
      // Relative to the file (`include_str!`) or (for nested crates) to the manifest directory (the working
      // directory of build scripts and tests): both are kept. One above the repository root is dropped when
      // the other stays inside it; when both leave, so does the blocker (repository-wide).
      const targets = bases.map(base => posix.normalize(posix.join(base, relativePath)).replace(/\/+$/, ""));
      const inside = targets.filter(target => target !== ".." && !target.startsWith("../"));
      for (const target of inside.length ? inside : targets) {
        if (target === "." || target === ".." || target.startsWith("../")) { directories.add(""); continue; }
        if (target === ownScope || target.startsWith(`${ownScope}/`)) continue;
        // A glob (a workspace member pattern) covers the directory before its first wildcard segment.
        const wildcard = target.search(/[*?[{]/);
        const cut = wildcard < 0 ? target : target.slice(0, wildcard);
        const directory = wildcard >= 0 ? (cut.includes("/") ? cut.slice(0, cut.lastIndexOf("/")) : "")
          : fileSet.has(target) ? posix.dirname(target) : target;
        directories.add(directory === "." ? "" : directory);
      }
    }
  }
}

export function nestedCargoScopes(context: Pick<AdapterContext, "repoPath" | "files">): Array<{ directory: string; reason: string; files?: string[] }> | undefined {
  const manifests = context.files.filter(file => file.endsWith("/Cargo.toml")).map(file => file.slice(0, -"/Cargo.toml".length)).sort();
  const roots = manifests.filter(directory => !manifests.some(other => other !== directory && directory.startsWith(`${other}/`)));
  const rootOf = (file: string) => roots.find(root => file.startsWith(`${root}/`));
  const stray = context.files.filter(file => file.endsWith(".rs") && !rootOf(file));
  if (!roots.length && !stray.length) return undefined;
  if (stray.some(file => !file.includes("/") || file.startsWith(".github/"))) return undefined;
  const fileSet = new Set(context.files);
  const rootScopes: Array<{ directory: string; reason: string; files?: string[] }> = [];
  if (roots.length) {
    const escapes = new Map<string, Set<string>>(roots.map(root => [root, new Set<string>()]));
    for (const file of context.files) {
      const root = rootOf(file);
      if (!root || !(file.endsWith(".rs") || file.endsWith("/Cargo.toml"))) continue;
      const manifest = manifests.filter(directory => file.startsWith(`${directory}/`)).sort((a, b) => b.length - a.length)[0]!;
      collectRustEscapingDirectories(context.repoPath, file, [...new Set([posix.dirname(file), manifest])], root, fileSet, escapes.get(root)!);
    }
    const namers = new Map<string, Set<string>>(roots.map(root => [root, new Set<string>()]));
    const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const file of context.files) {
      if (rootOf(file)) continue;
      const config = CARGO_PARENT_CONFIG.exec(file);
      if (config) {
        const owner = config[1] ?? "";
        for (const root of roots) if (owner === "" || root.startsWith(`${owner}/`)) namers.get(root)!.add(file);
        continue;
      }
      if (!CARGO_NAMER_FILE.test(file)) continue;
      let text: string;
      // An unreadable build file may name any root.
      try { text = readFileSync(resolve(context.repoPath, file), "utf8"); } catch { for (const root of roots) namers.get(root)!.add(file); continue; }
      const directory = posix.dirname(file) === "." ? "" : posix.dirname(file);
      for (const root of roots) {
        // Either name ends with the root's own directory name.
        if (!text.includes(posix.basename(root))) continue;
        const names = new Set([root, directory ? posix.relative(directory, root) : root]);
        if ([...names].some(name => new RegExp(`(?<![\\w.\\-])(?:\\./)?${escape(name)}(?![\\w.\\-])`).test(text))) namers.get(root)!.add(file);
      }
    }
    for (const root of roots) {
      const reason = `Rust code without a root Cargo.toml is not modelled; a change that reaches ${root} requires full validation`;
      const files = [...namers.get(root)!].sort();
      for (const directory of [root, ...[...escapes.get(root)!].sort()]) {
        rootScopes.push({ directory, reason, ...(files.length ? { files } : {}) });
      }
    }
  }
  const allStrayDirs = [...new Set(stray.map(file => posix.dirname(file)))].sort();
  const strayDirs = allStrayDirs.filter(directory => !allStrayDirs.some(other => other !== directory && directory.startsWith(`${other}/`)));
  const strayEscapes = new Map<string, Set<string>>(strayDirs.map(directory => [directory, new Set<string>()]));
  for (const file of stray) {
    const owner = strayDirs.find(directory => file.startsWith(`${directory}/`))!;
    collectRustEscapingDirectories(context.repoPath, file, [posix.dirname(file)], owner, fileSet, strayEscapes.get(owner)!);
  }
  const strayScopes: Array<{ directory: string; reason: string; files?: string[] }> = [];
  for (const directory of strayDirs) {
    const reason = `Rust code without a root Cargo.toml is not modelled; a change that reaches ${directory} requires full validation`;
    for (const scoped of [directory, ...[...strayEscapes.get(directory)!].sort()]) {
      strayScopes.push({ directory: scoped, reason });
    }
  }
  return [...rootScopes, ...strayScopes];
}

export const rustAdapter: RepositoryAdapter = {
  id: "rust", version: "3", kind: "language",
  detect: ({ files }) => files.some(file => /(?:^|\/)Cargo\.toml$/.test(file) || file.endsWith(".rs")),
  analyze(context) {
    const failure = contribution(this);
    if (!context.files.includes("Cargo.toml")) {
      const nested = nestedCargoScopes(context);
      if (nested) return { ...failure, confinedOnly: true, directoryBlockers: nested };
      failure.blockers.push("Rust support requires a root Cargo.toml");
      return failure;
    }
    const configs = [...context.files.filter(file => /(?:^|\/)\.cargo\/config(?:\.toml)?$/.test(file)).map(file => resolve(context.repoPath, file)),
      ...cargoConfigLocations(context.repoPath)];
    const changed = (host: RustHost | undefined) => configs.some(path => changesBuild(path, host))
      || Object.entries(process.env).some(([key, value]) => value && compilerEnvironmentApplies(key, host));
    // Ask rustc for the host only when a target-specific stanza or variable could be another platform's.
    let host: RustHost | undefined;
    if (changed(undefined) && (!(host = rustHost(context.repoPath)) || changed(host))) {
      failure.blockers.push("Custom Cargo configuration or compiler environment requires full validation");
      return failure;
    }
    try {
      // No compilation, build scripts or tests. Offline + locked prevents
      // dependency downloads and changes to the repository's Cargo.lock;
      // rustup must not install a missing toolchain on this read-only path.
      const output = execFileSync("cargo", ["metadata", "--format-version", "1", "--all-features", "--offline", "--locked"], {
        cwd: context.repoPath, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
        windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, RUSTUP_AUTO_INSTALL: "0" },
      });
      return analyzeRustMetadata(context, output, cargoFeatureResolver(context.repoPath), host);
    } catch {
      failure.blockers.push("Cargo metadata unavailable: install Rust and repository dependencies; offline, locked metadata must succeed");
      return failure;
    }
  },
};
