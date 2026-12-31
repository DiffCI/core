// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import type { DependencyEdge } from "../types.js";
import { contribution, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Elixir (Mix + ExUnit) repositories, steps 1–3 of #590: detect a single Mix project (`mix.exs`),
 * discover its ExUnit test files (`test/**\/*_test.exs`), statically map `defmodule` declarations
 * (including nested modules, multiple modules per file, and test modules), and link files by the
 * modules they reference (`alias`, `import`, `require`, `use`, structs, and remote calls).
 * Static reading only; Elixir and Mix are never executed.
 *
 * Not registered in REPOSITORY_ADAPTERS yet: registration waits until `mix test` command generation
 * and fallback rules land. Every analyzed Mix project still records a blocker so an incomplete
 * graph never looks like "nothing affected".
 */

const IGNORED_DIRS = new Set(["deps", "_build", ".elixir_ls"]);
const STATIC_MODULE_NAME = /^[A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)*$/;
const MODULE_OR_SELF = /^(?:__MODULE__|[A-Z][A-Za-z0-9_]*)(?:\.[A-Z][A-Za-z0-9_]*)*$/;

function isIgnored(path: string): boolean {
  return path.split("/").slice(0, -1).some(segment => IGNORED_DIRS.has(segment));
}

function mixManifests(files: readonly string[]): string[] {
  return files
    .filter(file => (file === "mix.exs" || file.endsWith("/mix.exs")) && !isIgnored(file))
    .sort();
}

function isElixirSource(file: string): boolean {
  return /^lib\/.*\.ex$/.test(file) && !isIgnored(file);
}

function isExUnitTest(file: string): boolean {
  return /^test\/.*_test\.exs$/.test(file) && !isIgnored(file);
}

function blank(text: string): string {
  return text.replace(/[^\n]/g, " ");
}

const SIGIL_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
  "/": "/",
  "|": "|",
  "\"": "\"",
  "'": "'",
};

function scanQuoted(
  source: string,
  start: number,
  close: string,
  interpolate: boolean,
  out: string[],
): number {
  let j = start;
  while (j < source.length) {
    if (source.startsWith(close, j)) {
      out.push(blank(close));
      return j + close.length;
    }
    if (source[j] === "\\") {
      const stop = Math.min(source.length, j + 2);
      out.push(blank(source.slice(j, stop)));
      j = stop;
      continue;
    }
    if (interpolate && source[j] === "#" && source[j + 1] === "{") {
      out.push("  ");
      j = scanInterpolation(source, j + 2, out);
      continue;
    }
    out.push(source[j] === "\n" ? "\n" : " ");
    j++;
  }
  return source.length;
}

function scanSigil(source: string, start: number, out: string[]): number | undefined {
  const rest = source.slice(start + 1);
  const nameMatch = /^(?:[a-z]|[A-Z][A-Z0-9_]*)/.exec(rest);
  if (!nameMatch) return undefined;
  const sigilName = nameMatch[0];
  const delimStart = start + 1 + sigilName.length;
  const first = source[delimStart];
  if (!first) return undefined;

  let open: string;
  let close: string;
  if ((first === "\"" || first === "'") && source.startsWith(first.repeat(3), delimStart)) {
    open = first.repeat(3);
    close = open;
  } else if (first in SIGIL_CLOSE) {
    open = first;
    close = SIGIL_CLOSE[first]!;
  } else {
    return undefined;
  }

  const contentStart = delimStart + open.length;
  out.push(blank(source.slice(start, contentStart)));
  const interpolate = sigilName.length === 1 && sigilName >= "a" && sigilName <= "z";
  return scanQuoted(source, contentStart, close, interpolate, out);
}

function scanNonCodeToken(source: string, i: number, out: string[]): number | undefined {
  const char = source[i]!;
  if (char === "#") {
    const end = source.indexOf("\n", i);
    const stop = end === -1 ? source.length : end;
    out.push(blank(source.slice(i, stop)));
    return stop;
  }
  if (char === "?") {
    const prev = i > 0 ? source[i - 1]! : "";
    if (!/[A-Za-z0-9_]/.test(prev) && i + 1 < source.length) {
      const stop = Math.min(source.length, i + (source[i + 1] === "\\" ? 3 : 2));
      out.push(blank(source.slice(i, stop)));
      return stop;
    }
    return undefined;
  }
  if (char === "~") {
    return scanSigil(source, i, out);
  }
  if (char === "\"" || char === "'") {
    const quote = source.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
    out.push(blank(quote));
    return scanQuoted(source, i + quote.length, quote, true, out);
  }
  return undefined;
}

function scanInterpolation(source: string, start: number, out: string[]): number {
  let j = start;
  let depth = 1;
  while (j < source.length) {
    const stop = scanNonCodeToken(source, j, out);
    if (stop !== undefined) {
      j = stop;
      continue;
    }
    if (source[j] === "{") {
      depth++;
      out.push("{");
    } else if (source[j] === "}" && --depth === 0) {
      out.push(" ");
      return j + 1;
    } else {
      out.push(source[j]!);
    }
    j++;
  }
  return source.length;
}

/** Replaces non-code literals with spaces while keeping line breaks and `#{...}` interpolation code. */
export function stripElixirNonCode(source: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < source.length) {
    const stop = scanNonCodeToken(source, i, out);
    if (stop !== undefined) {
      i = stop;
      continue;
    }
    out.push(source[i]!);
    i++;
  }
  return out.join("");
}

export interface ElixirParsedModules {
  modules: string[];
  blockers: string[];
}

export interface ElixirParsedFile extends ElixirParsedModules {
  references: string[];
}

export interface ElixirDependencyLinks {
  edges: DependencyEdge[];
  blockers: string[];
}

interface BlockFrame {
  module: string | null;
  aliases: Map<string, string>;
}

function currentPrefix(stack: readonly BlockFrame[]): string {
  return stack
    .map(frame => frame.module)
    .filter((entry): entry is string => entry !== null)
    .join(".");
}

function activeAliases(rootAliases: Map<string, string>, stack: readonly BlockFrame[]): Map<string, string> {
  return stack.length > 0 ? stack[stack.length - 1]!.aliases : rootAliases;
}

function pushFrame(rootAliases: Map<string, string>, stack: BlockFrame[], module: string | null): void {
  stack.push({ module, aliases: new Map(activeAliases(rootAliases, stack)) });
}

function resolveModuleRef(raw: string, prefix: string, aliases: ReadonlyMap<string, string>): string | undefined {
  if (raw === "__MODULE__") return prefix || undefined;
  if (raw.startsWith("__MODULE__.")) {
    return prefix ? `${prefix}.${raw.slice("__MODULE__.".length)}` : undefined;
  }
  const dot = raw.indexOf(".");
  if (dot === -1) {
    return aliases.get(raw) ?? raw;
  }
  const head = raw.slice(0, dot);
  const expanded = aliases.get(head);
  return expanded ? `${expanded}${raw.slice(dot)}` : raw;
}

function lastSegment(moduleName: string): string {
  const dot = moduleName.lastIndexOf(".");
  return dot === -1 ? moduleName : moduleName.slice(dot + 1);
}

function readDirectiveTarget(text: string, start: number): { target: string; nextIndex: number } {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;

  let end = i;
  let parenDepth = 0;
  let braceDepth = 0;
  while (end < text.length) {
    const char = text[end]!;
    if (char === "(") parenDepth++;
    else if (char === ")" && parenDepth > 0) parenDepth--;
    else if (char === "{") braceDepth++;
    else if (char === "}" && braceDepth > 0) braceDepth--;
    else if (parenDepth === 0 && braceDepth === 0 && (char === "," || char === ";" || char === "\n")) break;
    else if (parenDepth === 0 && braceDepth === 0 && char === "d" && /\bdo\b/.test(text.slice(end, end + 2)) && !/[A-Za-z0-9_]/.test(text[end + 2] ?? "") && /\s/.test(text[end - 1] ?? "")) break;
    end++;
  }
  return { target: text.slice(i, end).trim(), nextIndex: end };
}

function handleAliasDirective(
  file: string,
  text: string,
  afterKeyword: number,
  prefix: string,
  aliases: Map<string, string>,
  references: Set<string>,
  blockers: string[],
): number {
  const { target, nextIndex } = readDirectiveTarget(text, afterKeyword);
  const multiMatch = /^((?:__MODULE__|[A-Z][A-Za-z0-9_]*)(?:\.[A-Z][A-Za-z0-9_]*)*)\.\{([\s\S]*)\}$/.exec(target);
  if (multiMatch) {
    const base = resolveModuleRef(multiMatch[1]!, prefix, aliases);
    const items = multiMatch[2]!.split(",").map(item => item.trim()).filter(Boolean);
    if (!base || !items.length || items.some(item => !STATIC_MODULE_NAME.test(item))) {
      blockers.push(`Elixir ${file}: dynamic or unreadable module reference requires full validation`);
      return nextIndex;
    }
    for (const item of items) {
      const full = `${base}.${item}`;
      references.add(full);
      aliases.set(lastSegment(item), full);
    }
    return nextIndex;
  }

  if (!MODULE_OR_SELF.test(target)) {
    blockers.push(`Elixir ${file}: dynamic or unreadable module reference requires full validation`);
    return nextIndex;
  }

  const resolved = resolveModuleRef(target, prefix, aliases);
  if (!resolved) {
    blockers.push(`Elixir ${file}: dynamic or unreadable module reference requires full validation`);
    return nextIndex;
  }
  references.add(resolved);

  let bindAs = lastSegment(resolved);
  const rest = text.slice(nextIndex);
  const asMatch = /^\s*,\s*as\s*:\s*([A-Z][A-Za-z0-9_]*)/.exec(rest);
  let advance = nextIndex;
  if (asMatch) {
    bindAs = asMatch[1]!;
    advance = nextIndex + asMatch[0].length;
  }
  aliases.set(bindAs, resolved);
  return advance;
}

function handleModuleDirective(
  file: string,
  text: string,
  afterKeyword: number,
  prefix: string,
  aliases: ReadonlyMap<string, string>,
  references: Set<string>,
  blockers: string[],
): number {
  const { target, nextIndex } = readDirectiveTarget(text, afterKeyword);
  if (!MODULE_OR_SELF.test(target)) {
    blockers.push(`Elixir ${file}: dynamic or unreadable module reference requires full validation`);
    return nextIndex;
  }
  const resolved = resolveModuleRef(target, prefix, aliases);
  if (!resolved) {
    blockers.push(`Elixir ${file}: dynamic or unreadable module reference requires full validation`);
    return nextIndex;
  }
  references.add(resolved);
  return nextIndex;
}

/** Index just past the `)` matching the `(` at `open`, or the end of the text when it never closes. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

function readDefmoduleHeader(text: string, start: number): { rawName: string; opensBlock: boolean; nextIndex: number } {
  let i = start;
  while (i < text.length && /\s/.test(text[i]!)) i++;

  let nameEnd = i;
  let parenDepth = 0;
  while (nameEnd < text.length) {
    const char = text[nameEnd]!;
    if (char === "(") {
      parenDepth++;
      nameEnd++;
      continue;
    }
    if (char === ")") {
      if (parenDepth > 0) parenDepth--;
      nameEnd++;
      continue;
    }
    if (parenDepth === 0 && (char === "," || char === "\n" || /\s/.test(char))) break;
    nameEnd++;
  }

  const rawName = text.slice(i, nameEnd).trim();
  let rest = nameEnd;
  while (rest < text.length && (text[rest] === " " || text[rest] === "\t")) rest++;

  if (text[rest] === ",") {
    let afterComma = rest + 1;
    while (afterComma < text.length && /\s/.test(text[afterComma]!)) afterComma++;
    const doMatch = /^do\s*:/.exec(text.slice(afterComma));
    if (doMatch) {
      return { rawName, opensBlock: false, nextIndex: afterComma + doMatch[0].length };
    }
  }

  if (/\bdo\b(?!:)/.test(text.slice(rest, rest + 2)) && !/[A-Za-z0-9_]/.test(text[rest + 2] ?? "")) {
    return { rawName, opensBlock: true, nextIndex: rest + 2 };
  }

  return { rawName, opensBlock: true, nextIndex: rest };
}

/** Single shared walker extracting `defmodule` declarations and scoped module references. */
export function parseElixirFile(file: string, source: string): ElixirParsedFile {
  const text = stripElixirNonCode(source);
  const modules: string[] = [];
  const references = new Set<string>();
  const blockers: string[] = [];
  const rootAliases = new Map<string, string>();
  const stack: BlockFrame[] = [];
  /** Open `defmodule X, do: (...)` bodies: where each one ends, and the stack depth to restore there. */
  const inlineBodies: Array<{ end: number; depth: number }> = [];
  const token =
    /%(__MODULE__|[A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)*)(?=\s*\{)|\b(defmodule|alias|import|require|use|do|fn|end)\b|\b((?:__MODULE__|[A-Z][A-Za-z0-9_]*)(?:\.[A-Z][A-Za-z0-9_]*)*)\.(?=[a-z_])/g;

  let match: RegExpExecArray | null;
  while ((match = token.exec(text))) {
    while (inlineBodies.length && inlineBodies[inlineBodies.length - 1]!.end <= match.index) {
      stack.length = Math.min(stack.length, inlineBodies.pop()!.depth);
    }

    const structRef = match[1];
    if (structRef) {
      const resolved = resolveModuleRef(structRef, currentPrefix(stack), activeAliases(rootAliases, stack));
      if (resolved) references.add(resolved);
      continue;
    }

    const remoteRef = match[3];
    if (remoteRef) {
      const prev = match.index > 0 ? text[match.index - 1] : "";
      if (prev === "." || prev === ":") continue;
      const resolved = resolveModuleRef(remoteRef, currentPrefix(stack), activeAliases(rootAliases, stack));
      if (resolved) references.add(resolved);
      continue;
    }

    const word = match[2]!;
    const prev = match.index > 0 ? text[match.index - 1] : "";
    const afterIndex = match.index + word.length;
    const next = text[afterIndex] ?? "";

    if (prev === "." || prev === ":" || next === ":" || next === "?") continue;
    // `do!` is a name, but `end!= x` is `end` followed by the `!=` operator.
    if (next === "!" && text[afterIndex + 1] !== "=") continue;

    if (word === "defmodule") {
      const header = readDefmoduleHeader(text, afterIndex);
      if (STATIC_MODULE_NAME.test(header.rawName)) {
        const prefix = currentPrefix(stack);
        const fullName = prefix ? `${prefix}.${header.rawName}` : header.rawName;
        modules.push(fullName);
        if (header.opensBlock) pushFrame(rootAliases, stack, header.rawName);
      } else {
        blockers.push(`Elixir ${file}: dynamic or unreadable defmodule name requires full validation`);
        if (header.opensBlock) pushFrame(rootAliases, stack, null);
      }
      if (!header.opensBlock) {
        let body = header.nextIndex;
        while (body < text.length && /\s/.test(text[body]!)) body++;
        if (text[body] === "(") {
          inlineBodies.push({ end: closingParen(text, body), depth: stack.length });
          pushFrame(rootAliases, stack, STATIC_MODULE_NAME.test(header.rawName) ? header.rawName : null);
        } else if (/^defmodule\b/.test(text.slice(body, body + 10))) {
          blockers.push(`Elixir ${file}: defmodule nested in an unparenthesized do: requires full validation`);
        }
      }
      token.lastIndex = header.nextIndex;
      continue;
    }

    if (word === "alias") {
      token.lastIndex = handleAliasDirective(
        file,
        text,
        afterIndex,
        currentPrefix(stack),
        activeAliases(rootAliases, stack),
        references,
        blockers,
      );
      continue;
    }

    if (word === "import" || word === "require" || word === "use") {
      token.lastIndex = handleModuleDirective(
        file,
        text,
        afterIndex,
        currentPrefix(stack),
        activeAliases(rootAliases, stack),
        references,
        blockers,
      );
      continue;
    }

    if (word === "do" || word === "fn") {
      pushFrame(rootAliases, stack, null);
      continue;
    }

    if (word === "end" && stack.length > 0) {
      stack.pop();
    }
  }

  return { modules, references: [...references].sort(), blockers: [...new Set(blockers)] };
}

/** Extracts full `defmodule` names (resolving nesting) and flags dynamic/unreadable names as blockers. */
export function parseElixirModules(file: string, source: string): ElixirParsedModules {
  const { modules, blockers } = parseElixirFile(file, source);
  return { modules, blockers };
}

/** Links each file to every defining file of the modules it references. */
export function linkElixirDependencies(
  files: readonly string[],
  read: (file: string) => string,
  moduleMap: Readonly<Record<string, readonly string[]>>,
): ElixirDependencyLinks {
  const projectRoots = new Set(
    Object.keys(moduleMap)
      .map(name => name.split(".")[0]!)
      .filter(root => root !== "Mix"),
  );
  const hasMixTasks = Object.keys(moduleMap).some(name => name.startsWith("Mix.Tasks."));
  const isProjectRef = (ref: string) =>
    projectRoots.has(ref.split(".")[0]!) || (hasMixTasks && ref.startsWith("Mix.Tasks."));
  const seenEdges = new Set<string>();
  const edges: DependencyEdge[] = [];
  const blockers: string[] = [];

  for (const file of [...files].sort()) {
    const parsed = parseElixirFile(file, read(file));
    blockers.push(...parsed.blockers);

    for (const ref of parsed.references) {
      const owners = moduleMap[ref];
      if (!owners) {
        if (isProjectRef(ref)) {
          blockers.push(`Elixir ${file}: unresolved project module ${ref} requires full validation`);
        }
        continue;
      }

      for (const targetFile of owners) {
        if (targetFile === file) continue;
        const key = `${file}->${targetFile}`;
        if (seenEdges.has(key)) continue;
        seenEdges.add(key);
        edges.push({ from: file, to: targetFile, kind: "import" });
      }
    }
  }

  edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return { edges, blockers: [...new Set(blockers)] };
}

/** Maps each module name to all defining files (sorted). Duplicate definitions keep every file. */
export function mapElixirModules(
  files: readonly string[],
  read: (file: string) => string,
): { modules: Record<string, string[]>; blockers: string[] } {
  const byModule = new Map<string, Set<string>>();
  const blockers: string[] = [];

  for (const file of [...files].sort()) {
    const parsed = parseElixirModules(file, read(file));
    blockers.push(...parsed.blockers);
    for (const moduleName of parsed.modules) {
      const owners = byModule.get(moduleName) ?? new Set<string>();
      owners.add(file);
      byModule.set(moduleName, owners);
    }
  }

  const modules: Record<string, string[]> = {};
  for (const moduleName of [...byModule.keys()].sort()) {
    modules[moduleName] = [...byModule.get(moduleName)!].sort();
  }
  return { modules, blockers: [...new Set(blockers)] };
}

export function analyzeElixir(context: AdapterContext): AdapterContribution {
  const result = contribution(elixirAdapter);
  const manifests = mixManifests(context.files);

  if (!manifests.length) {
    result.blockers.push("Elixir analysis found no mix.exs");
    return result;
  }

  if (!manifests.includes("mix.exs")) {
    result.blockers.push(
      `Elixir Mix project outside the repository root (${manifests.join(", ")}) is not yet supported; full validation required`,
    );
    return result;
  }

  const sources = context.files.filter(isElixirSource).sort();
  const tests = context.files.filter(isExUnitTest).sort();
  const analyzedFiles = [...new Set([...sources, ...tests])].sort();

  result.sourcePaths.push(...analyzedFiles);
  result.testFiles.push(...tests);

  const read = (file: string) => readFileSync(posix.join(context.repoPath, file), "utf8");
  const mapped = mapElixirModules(analyzedFiles, read);
  const linked = linkElixirDependencies(analyzedFiles, read, mapped.modules);

  result.edges.push(...linked.edges);
  result.blockers.push(...new Set([...mapped.blockers, ...linked.blockers]));

  if (!tests.length) {
    result.blockers.push("Elixir Mix project contains no test/**/*_test.exs test files; full validation required");
    return result;
  }

  result.blockers.push("Elixir dependency analysis is not yet implemented; full validation required");
  return result;
}

/** Unregistered until dependency linking and `mix test` command planning land (#590). */
export const elixirAdapter: RepositoryAdapter = {
  id: "elixir",
  version: "3",
  kind: "language",
  detect: ({ files }) => mixManifests(files).length > 0,
  analyze: analyzeElixir,
};
