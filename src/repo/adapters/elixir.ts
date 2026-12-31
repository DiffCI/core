// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { contribution, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Elixir (Mix + ExUnit) repositories, steps 1–2 of #590: detect a single Mix project (`mix.exs`),
 * discover its ExUnit test files (`test/**\/*_test.exs`), and statically map `defmodule` declarations
 * (including nested modules, multiple modules per file, and test modules) to their files.
 * Static reading only; Elixir and Mix are never executed.
 *
 * Not registered in REPOSITORY_ADAPTERS yet: registration waits until module dependency linking
 * and `mix test` command generation land. Every analyzed Mix project records a blocker so an
 * incomplete graph never looks like "nothing affected".
 */

const IGNORED_DIRS = new Set(["deps", "_build", ".elixir_ls"]);
const STATIC_MODULE_NAME = /^[A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)*$/;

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

function scanQuoted(source: string, start: number, close: string, interpolate: boolean): number {
  let j = start;
  while (j < source.length) {
    if (source.startsWith(close, j)) return j + close.length;
    if (source[j] === "\\") {
      j += 2;
      continue;
    }
    if (interpolate && source[j] === "#" && source[j + 1] === "{") {
      j = scanInterpolation(source, j + 2);
      continue;
    }
    j++;
  }
  return source.length;
}

function scanSigilEnd(source: string, start: number): number | undefined {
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

  const interpolate = sigilName.length === 1 && sigilName >= "a" && sigilName <= "z";
  return scanQuoted(source, delimStart + open.length, close, interpolate);
}

function scanNonCodeToken(source: string, i: number): number | undefined {
  const char = source[i]!;
  if (char === "#") {
    const end = source.indexOf("\n", i);
    return end === -1 ? source.length : end;
  }
  if (char === "?") {
    const prev = i > 0 ? source[i - 1]! : "";
    if (!/[A-Za-z0-9_]/.test(prev) && i + 1 < source.length) {
      return Math.min(source.length, i + (source[i + 1] === "\\" ? 3 : 2));
    }
    return undefined;
  }
  if (char === "~") {
    return scanSigilEnd(source, i);
  }
  if (char === "\"" || char === "'") {
    const quote = source.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
    return scanQuoted(source, i + quote.length, quote, true);
  }
  return undefined;
}

function scanInterpolation(source: string, start: number): number {
  let j = start;
  let depth = 1;
  while (j < source.length) {
    const stop = scanNonCodeToken(source, j);
    if (stop !== undefined) {
      j = stop;
      continue;
    }
    if (source[j] === "{") depth++;
    else if (source[j] === "}" && --depth === 0) return j + 1;
    j++;
  }
  return source.length;
}

/** Replaces `#` comments, char literals, sigils, strings, charlists, and heredocs with spaces, keeping line breaks. */
export function stripElixirNonCode(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const stop = scanNonCodeToken(source, i);
    if (stop !== undefined) {
      out += blank(source.slice(i, stop));
      i = stop;
      continue;
    }
    out += source[i]!;
    i++;
  }
  return out;
}

export interface ElixirParsedModules {
  modules: string[];
  blockers: string[];
}

function currentPrefix(stack: ReadonlyArray<string | null>): string {
  return stack.filter((entry): entry is string => entry !== null).join(".");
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

/** Extracts full `defmodule` names (resolving nesting) and flags dynamic/unreadable names as blockers. */
export function parseElixirModules(file: string, source: string): ElixirParsedModules {
  const text = stripElixirNonCode(source);
  const modules: string[] = [];
  const blockers: string[] = [];
  const stack: Array<string | null> = [];
  /** Open `defmodule X, do: (...)` bodies: where each one ends, and the stack depth to restore there. */
  const inlineBodies: Array<{ end: number; depth: number }> = [];
  const token = /\b(defmodule|do|fn|end)\b/g;

  let match: RegExpExecArray | null;
  while ((match = token.exec(text))) {
    const word = match[1]!;
    const prev = match.index > 0 ? text[match.index - 1] : "";
    const afterIndex = match.index + word.length;
    const next = text[afterIndex] ?? "";

    if (prev === "." || prev === ":" || next === ":" || next === "?") continue;
    // `do!` is a name, but `end!= x` is `end` followed by the `!=` operator.
    if (next === "!" && text[afterIndex + 1] !== "=") continue;

    while (inlineBodies.length && inlineBodies[inlineBodies.length - 1]!.end <= match.index) {
      stack.length = Math.min(stack.length, inlineBodies.pop()!.depth);
    }

    if (word === "defmodule") {
      const header = readDefmoduleHeader(text, afterIndex);
      if (STATIC_MODULE_NAME.test(header.rawName)) {
        const prefix = currentPrefix(stack);
        const fullName = prefix ? `${prefix}.${header.rawName}` : header.rawName;
        modules.push(fullName);
        if (header.opensBlock) stack.push(header.rawName);
      } else {
        blockers.push(`Elixir ${file}: dynamic or unreadable defmodule name requires full validation`);
        if (header.opensBlock) stack.push(null);
      }
      if (!header.opensBlock) {
        let body = header.nextIndex;
        while (body < text.length && /\s/.test(text[body]!)) body++;
        if (text[body] === "(") {
          inlineBodies.push({ end: closingParen(text, body), depth: stack.length });
          stack.push(STATIC_MODULE_NAME.test(header.rawName) ? header.rawName : null);
        } else if (/^defmodule\b/.test(text.slice(body, body + 10))) {
          blockers.push(`Elixir ${file}: defmodule nested in an unparenthesized do: requires full validation`);
        }
      }
      token.lastIndex = header.nextIndex;
      continue;
    }

    if (word === "do" || word === "fn") {
      stack.push(null);
      continue;
    }

    if (word === "end" && stack.length > 0) {
      stack.pop();
    }
  }

  return { modules, blockers: [...new Set(blockers)] };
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

  const mapped = mapElixirModules(analyzedFiles, file => readFileSync(posix.join(context.repoPath, file), "utf8"));
  result.blockers.push(...mapped.blockers);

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
  version: "2",
  kind: "language",
  detect: ({ files }) => mixManifests(files).length > 0,
  analyze: analyzeElixir,
};
