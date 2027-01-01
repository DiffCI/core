// SPDX-License-Identifier: MIT
/**
 * The script code of a Svelte or Astro component (#585).
 *
 * Reads the text only; no compiler and none of the project's configuration runs. A component is readable
 * when everything in it that can load another file is a script this returns. Anything else gives
 * `undefined`, and the component keeps the blocker for components DiffCI does not read (component-imports.ts,
 * #584): a change it may load runs the full suite. So a wrong "unreadable" costs time, not a missed test.
 */
import ts from "typescript";

import { exportedConfigObject, SVELTE_CONFIG } from "./sveltekit.js";

/** Component files whose imports DiffCI can read. */
export const READABLE_COMPONENT = /\.(?:svelte|astro)$/i;

const ATTRIBUTES = String.raw`(?:[^>"'{}]|"[^"]*"|'[^']*'|\{[^{}]*\})*`;
const SCRIPT_OPEN = new RegExp(String.raw`<script(?=[\s>/])(${ATTRIBUTES})>`, "iy");
const attribute = (attributes: string, name: string) => new RegExp(String.raw`(?:^|\s)${name}\s*=\s*["']?([^"'\s>]*)`, "i").exec(attributes)?.[1];

/** Markup or styles that may load a file: a dynamic import, a stylesheet directive, or a quoted or `url()` path
 * that is relative or starts with an alias. A root-absolute path is served, not loaded by the module. */
const LOADS_FILE = /\bimport\s*[({.]|^\s*import\s|\brequire\s*\(|\bAstro\s*\.\s*glob\b|@(?:import|use|forward|plugin|config|reference|source|tailwind|value|custom-media)\b|["'`(=]\s*(?:\.{1,2}|[@$~#][\w-]*)\/|\bcomposes\s*:/m;

/** Splits the markup into script bodies and everything else; undefined when a script cannot be read. */
function splitScripts(text: string): { scripts: string[]; rest: string } | undefined {
  const scripts: string[] = [];
  let rest = "", at = 0;
  while (at < text.length) {
    const comment = text.indexOf("<!--", at);
    const next = /<script(?=[\s>/])/i.exec(text.slice(at));
    const script = next ? at + next.index : -1;
    if (comment >= 0 && (script < 0 || comment < script)) {
      const end = text.indexOf("-->", comment + 4);
      // A comment opener inside a string would hide a real script.
      if (end < 0 || /<script/i.test(text.slice(comment, end))) return undefined;
      rest += text.slice(at, comment);
      at = end + 3;
      continue;
    }
    if (script < 0) break;
    rest += text.slice(at, script);
    SCRIPT_OPEN.lastIndex = script;
    const open = SCRIPT_OPEN.exec(text);
    if (!open) return undefined;
    const attributes = open[1]!;
    const start = script + open[0].length;
    if (/\/\s*$/.test(attributes)) return undefined;
    const close = /<\/script\s*>/i.exec(text.slice(start));
    if (!close) return undefined;
    const body = text.slice(start, start + close.index);
    const type = attribute(attributes, "type"), lang = attribute(attributes, "lang");
    if (/(?:^|\s)src\b/i.test(attributes) || (lang !== undefined && !/^(?:ts|js|typescript|javascript)$/i.test(lang))) return undefined;
    if (type !== undefined && !/^(?:module|text\/(?:javascript|typescript|babel)|application\/javascript)$/i.test(type)) rest += body;
    else scripts.push(body);
    at = start + close.index + close[0].length;
  }
  return { scripts, rest: rest + text.slice(at) };
}

/** One TypeScript source holding the component's scripts, or undefined when it cannot be read in full. */
export function componentScript(path: string, text: string): string | undefined {
  let markup = text.replace(/^\uFEFF/, "");
  const scripts: string[] = [];
  if (/\.astro$/i.test(path)) {
    const fence = /^\s*---([\s\S]*?)\n[ \t]*---/.exec(markup);
    if (fence) {
      scripts.push(fence[1]!);
      markup = markup.slice(fence[0].length);
    } else if (/^\s*---/m.test(markup)) return undefined;
  }
  const split = splitScripts(markup);
  if (!split || LOADS_FILE.test(split.rest)) return undefined;
  scripts.push(...split.scripts);
  if (scripts.some((script) => /\bAstro\s*\.\s*glob\b/.test(script))) return undefined;
  // Each script is checked alone: joined, one could close a bracket another left open.
  for (const script of scripts) {
    const parsed = ts.createSourceFile("component.ts", script, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    if ((parsed as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) return undefined;
  }
  return scripts.join("\n;\n");
}

const PREPROCESSOR_PACKAGE = /^(?:@sveltejs\/vite-plugin-svelte|@sveltejs\/kit\/vite|svelte-preprocess|mdsvex)$/;

/** Whether a bundler or Svelte configuration can add imports a component does not state: a preprocessor other
 * than the standard ones, or an auto-import plugin. A `svelte.config.*` that does not export a plain object may
 * hold either. Comments are not code: SvelteKit's own template mentions preprocessors in one. */
export function configurationAddsImports(text: string, path = "svelte.config.js"): boolean {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  if (SVELTE_CONFIG.test(path) && !exportedConfigObject(source)) return true;
  if (/auto-?import|import-?assets|unplugin-svelte-components|unplugin-vue-components/i.test(ts.createPrinter({ removeComments: true }).printFile(source))) return true;
  const imported = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    for (const name of [statement.importClause?.name, ...(bindings && ts.isNamedImports(bindings) ? bindings.elements.map((element) => element.name) : [])]) {
      if (name) imported.set(name.text, statement.moduleSpecifier.text);
    }
  }
  /** A call of a known preprocessor, whose options do not add code to what it compiles. */
  const standard = (node: ts.Expression): boolean => {
    if (ts.isArrayLiteralExpression(node)) return node.elements.every(standard);
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return false;
    const name = node.expression.text, from = imported.get(name);
    if (from ? !PREPROCESSOR_PACKAGE.test(from) : !/^(?:vitePreprocess|sveltePreprocess|preprocess|mdsvex)$/.test(name)) return false;
    return name === "mdsvex" || name === "vitePreprocess" || node.arguments.every((argument) => ts.isObjectLiteralExpression(argument)
      && !/\b(?:prependData|aliases|replace)\b|\.\.\./.test(argument.getText()));
  };
  let adds = false;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText().replace(/["']/g, "") === "preprocess") adds ||= !standard(node.initializer);
    else if ((ts.isShorthandPropertyAssignment(node) || ts.isMethodDeclaration(node) || ts.isPropertyAccessExpression(node)) && node.name.getText() === "preprocess") adds = true;
    if (!adds) ts.forEachChild(node, visit);
  };
  visit(source);
  return adds;
}

/** Framework modules that load no repository file. `astro:content`, `astro:actions` and `astro:db` do, and so
 * may any `virtual:` module whose plugin DiffCI does not know. */
export const FRAMEWORK_MODULE = /^(?:\$app\/|\$env\/|\$service-worker$|astro:(?:assets|transitions|middleware|i18n|env|components)(?:\/|$)|(?:svelte|astro)(?:\/|$)|virtual:(?:pwa-|uno\.css$))/;
/** SvelteKit and Astro write these type-only modules; they have no runtime code. */
export const GENERATED_TYPES = /^\.{1,2}\/(?:\.\.\/)*\$types(?:\.js)?$/;
