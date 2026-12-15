// SPDX-License-Identifier: MIT
import { posix } from "node:path";

/**
 * Stylesheet-to-stylesheet imports (#476, #479): CSS `@import`, Sass `@use`, `@forward` and `@import`,
 * and Less/Stylus `@import`. Original code; it reads only the quoted specifiers, never evaluates Sass.
 */

export const STYLESHEET_EXTENSIONS = [".css", ".scss", ".sass", ".less", ".styl", ".stylus"] as const;
const STYLESHEET = /\.(?:css|scss|sass|less|styl|stylus)$/i;

export function isStylesheetPath(path: string): boolean {
  return STYLESHEET.test(path);
}

export interface StyleImports {
  /** Quoted specifiers, in source order. */
  specifiers: string[];
  /** An import whose target is computed (interpolation, a variable, a concatenation). */
  dynamic: boolean;
}

/** Blank comments and, for the languages that have them, `//` line comments, keeping strings intact. */
function stripComments(source: string, lineComments: boolean): string {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === "\"" || c === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j;
    } else if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 1;
      out += " ";
    } else if (lineComments && c === "/" && source[i + 1] === "/" && source[i - 1] !== ":") {
      while (i < source.length && source[i] !== "\n") i++;
      out += "\n";
    } else out += c;
  }
  return out;
}

/** Every `@import`/`@use`/`@forward` statement's quoted specifiers. `url(...)` and `http(s)://` targets are dropped. */
export function readStyleImports(source: string, filePath: string): StyleImports {
  const lineComments = !/\.css$/i.test(filePath);
  const text = stripComments(source, lineComments);
  const specifiers: string[] = [];
  let dynamic = false;
  const statement = /@(?:import|use|forward)\b((?:[#@]\{[^}\n]*\}|[^;{}\n])*)/gi;
  for (const match of text.matchAll(statement)) {
    // `@import "a", "b" screen;` names two files; a trailing media query is not part of either.
    const clause = match[1]!;
    if (/[#$@]\{|\$[\w-]+|@\{|\+/.test(clause.replace(/"[^"]*"|'[^']*'/g, ""))) dynamic = true;
    for (const quoted of clause.matchAll(/"([^"]*)"|'([^']*)'/g)) {
      const specifier = quoted[1] ?? quoted[2] ?? "";
      if (!specifier) continue;
      if (/[#@]\{|\$\{/.test(specifier)) { dynamic = true; continue; }
      if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(specifier) || /^(?:https?|data):/i.test(specifier)) continue;
      specifiers.push(specifier);
    }
  }
  return { specifiers, dynamic };
}

/** Sass built-in modules (`sass:math`) name no file. */
export function isBuiltinStyleSpecifier(specifier: string): boolean {
  return /^sass:/.test(specifier);
}

/**
 * The repository file a specifier names from `importer`, trying Sass's partial (`_name`) and index
 * forms, or undefined. Package specifiers (`~pkg/x`, `bootstrap/scss/x`) resolve to nothing.
 */
export function resolveStyleImport(importer: string, specifier: string, exists: (path: string) => boolean): string | undefined {
  if (isBuiltinStyleSpecifier(specifier)) return undefined;
  const clean = specifier.replace(/[?#].*$/, "");
  const target = clean.startsWith("/") ? clean.slice(1) : posix.normalize(posix.join(posix.dirname(importer), clean));
  if (target.startsWith("../") || target === "..") return undefined;
  const dir = posix.dirname(target);
  const base = posix.basename(target);
  const join = (name: string) => (dir === "." ? name : `${dir}/${name}`);
  const candidates: string[] = [];
  if (STYLESHEET.test(base)) candidates.push(target, join(`_${base}`));
  else {
    for (const ext of STYLESHEET_EXTENSIONS) candidates.push(`${target}${ext}`, join(`_${base}${ext}`));
    for (const ext of STYLESHEET_EXTENSIONS) candidates.push(`${target}/index${ext}`, `${target}/_index${ext}`);
  }
  return candidates.find(exists);
}
