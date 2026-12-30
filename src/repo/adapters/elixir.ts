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

/** Replaces `#` comments, strings, charlists, and triple-quoted heredocs with spaces, keeping line breaks. */
export function stripElixirNonCode(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === "#") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      out += blank(source.slice(i, stop));
      i = stop;
      continue;
    }
    if (char === "\"" || char === "'") {
      const quote = source.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
      let j = i + quote.length;
      while (j < source.length && !source.startsWith(quote, j)) {
        j += source[j] === "\\" ? 2 : 1;
      }
      const stop = Math.min(source.length, j + quote.length);
      out += blank(source.slice(i, stop));
      i = stop;
      continue;
    }
    out += char;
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
    const lineEnd = text.indexOf("\n", rest);
    const tail = text.slice(rest, lineEnd === -1 ? text.length : lineEnd);
    if (/\bdo\s*:/.test(tail)) {
      return { rawName, opensBlock: false, nextIndex: lineEnd === -1 ? text.length : lineEnd };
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
  const token = /\b(defmodule|do|fn|end)\b/g;

  let match: RegExpExecArray | null;
  while ((match = token.exec(text))) {
    const word = match[1]!;
    const prev = match.index > 0 ? text[match.index - 1] : "";
    const afterIndex = match.index + word.length;
    const next = text[afterIndex] ?? "";

    if (prev === "." || next === ":") continue;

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
