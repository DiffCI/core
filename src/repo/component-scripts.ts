// SPDX-License-Identifier: MIT
/**
 * The script code of a Svelte or Astro component, or of an MDX page (#585).
 *
 * Reads the text only; no compiler and none of the project's configuration runs. A component is readable
 * when everything in it that can load another file is a script this returns. Anything else gives
 * `undefined`, and the component keeps the blocker for components DiffCI does not read (component-imports.ts,
 * #584): a change it may load runs the full suite. So a wrong "unreadable" costs time, not a missed test.
 */
import ts from "typescript";

import { exportedConfigObject, SVELTE_CONFIG } from "./sveltekit.js";

/** Component files whose imports DiffCI can read. */
export const READABLE_COMPONENT = /\.(?:svelte|astro|mdx)$/i;

const ATTRIBUTES = String.raw`(?:[^>"'{}]|"[^"]*"|'[^']*'|\{[^{}]*\})*`;
const SCRIPT_OPEN = new RegExp(String.raw`<script(?=[\s>/])(${ATTRIBUTES})>`, "iy");
/** An Astro script whose text is a template string: `<script set:html={`…`}>` (#618). */
const SCRIPT_FILLED = new RegExp(String.raw`<script(?=\s)(${ATTRIBUTES})\sset:html\s*=\s*\{\s*` + "`((?:[^`\\\\]|\\\\[\\s\\S])*)`" + String.raw`\s*\}(${ATTRIBUTES})>`, "iy");
const attribute = (attributes: string, name: string) => new RegExp(String.raw`(?:^|\s)${name}\s*=\s*["']?([^"'\s>]*)`, "i").exec(attributes)?.[1];

/** Markup or styles that may load a file: a dynamic import, a stylesheet directive, or a quoted or `url()` path
 * that is relative or starts with an alias. A root-absolute path is served, not loaded by the module. */
const LOADS_FILE = /\bimport\s*[({.]|^\s*import\s|\brequire\s*\(|\bAstro\s*\.\s*glob\b|@(?:import|use|forward|plugin|config|reference|source|tailwind|value|custom-media)\b|["'`(=]\s*(?:\.{1,2}|[@$~#][\w-]*)\/|\bcomposes\s*:/m;

/** A stylesheet or asset a style names by a relative or aliased path with its extension, which is one file and no pattern.
 * Tailwind's own stylesheet is a package. */
const STYLE_FILE = /@(?:import|reference)\s+(?:url\(\s*)?(["'])(?:tailwindcss(?:\/[\w./-]*)?|((?:\.{1,2}|[@$~#][\w-]*)\/[^"'\n$#{}?*]+\.(?:css|pcss|postcss|scss|sass|less)))\1(?:\s*\))?|\burl\(\s*(["']?)((?:\.{1,2}|[@$~#][\w-]*)\/[^"'()\s$#{}?*]+\.\w+)(?:[?#][\w=&.#-]*)?\3\s*\)/g;

/** Whether the text of a script filled through `set:html` can be searched like markup. A browser template is data.
 * Text the browser may run has to be known in full and import nothing; without a plain type, it may be run. */
function filledTextIsKnown(attributes: string, html: string): boolean {
  if (/(?:^|\s)(?:src|lang)\b/i.test(attributes) || /\$\{(?!\s*[A-Za-z_$][\w$]*\s*\})/.test(html)) return false;
  const type = /\{\s*\.\.\./.test(attributes) ? undefined : attribute(attributes, "type");
  const data = type !== undefined && /^[\w-]+\/[\w.+-]+$/.test(type) && !/script|babel|jsx|tsx/i.test(type);
  return data || !/\$\{|\b(?:import|require)\b/.test(html);
}

/** Splits the markup into script bodies and everything else; undefined when a script cannot be read. */
function splitScripts(text: string, astro: boolean): { scripts: string[]; rest: string } | undefined {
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
    SCRIPT_FILLED.lastIndex = script;
    const filled = astro ? SCRIPT_FILLED.exec(text) : null;
    if (filled) {
      const attributes = `${filled[1]} ${filled[3]}`;
      if (!filledTextIsKnown(attributes, filled[2]!)) return undefined;
      rest += filled[2];
      at = script + filled[0].length;
      // Astro closes `<script … />` itself. Otherwise the element must be empty: its text is the string.
      if (/\/\s*$/.test(attributes)) continue;
      const end = /^\s*<\/script\s*>/i.exec(text.slice(at));
      if (!end) return undefined;
      at += end[0].length;
      continue;
    }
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
    // `<script src="./menu.ts"></script>` loads that module; a served or remote address loads no repository module.
    const src = /(?:^|\s)src\s*=\s*(["'])([^"'\n{}?#]+)\1/i.exec(attributes)?.[2];
    if (src !== undefined && !body.trim() && /^(?:https?:)?\/|^\.{1,2}\/.+\.[cm]?[jt]s$/.test(src)) {
      if (src.startsWith(".")) scripts.push(`import ${JSON.stringify(src)};`);
      at = start + close.index + close[0].length;
      continue;
    }
    if (/(?:^|\s)src\b/i.test(attributes) || (lang !== undefined && !/^(?:ts|js|typescript|javascript)$/i.test(lang))) return undefined;
    if (type !== undefined && !/^(?:module|text\/(?:javascript|typescript|babel)|application\/javascript)$/i.test(type)) rest += body;
    else scripts.push(body);
    at = start + close.index + close[0].length;
  }
  return { scripts, rest: rest + text.slice(at) };
}

const parses = (code: string, kind: ts.ScriptKind) =>
  !(ts.createSourceFile("component.tsx", code, ts.ScriptTarget.Latest, false, kind) as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length;

/**
 * The top-level `import` and `export` statements of an MDX file, or undefined when anything else in it may load
 * a file. A statement starts at the margin and ends at the first blank line where it is complete, as in MDX.
 */
function mdxScript(text: string): string | undefined {
  const frontmatter = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  // Astro wraps the page in the component `layout` names.
  if (frontmatter && /^\s*["']?layout\b|\.{1,2}\//m.test(frontmatter[1]!)) return undefined;
  const lines = (frontmatter ? text.slice(frontmatter[0].length) : text).split("\n");
  const statements: string[] = [], rest: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    const fence = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      // A code block is an example. Only a fence at the margin is certain to end where its mark says.
      const close = new RegExp(`^ {0,3}\\${fence[0]}{${fence.length},}\\s*$`);
      do at++; while (at < lines.length && !close.test(lines[at]!));
      if (at >= lines.length) return undefined;
    } else if (/^(?:import|export)\b/.test(line)) {
      const start = at;
      let code = "";
      for (;; at++) {
        while (at < lines.length && lines[at]!.trim()) at++;
        code = lines.slice(start, at).join("\n");
        if (parses(code, ts.ScriptKind.TSX)) break;
        if (at >= lines.length) return undefined;
      }
      statements.push(code);
    } else rest.push(line);
  }
  const images = new Set<string>();
  const prose = rest.join("\n")
    // Inline code and links to other pages load nothing.
    .replace(/(`+)[^`\n]+\1(?!`)/g, (span) => span.includes("${") ? span : "")
    .replace(/(?<!!)\[[^\[\]!]*\]\([^()\n]*\)/g, "")
    // A relative image becomes an import in Astro and with common plugins, so it counts as one here.
    .replace(/!\[[^\[\]]*\]\(\s*(\.{1,2}\/[^\s()<>"'`{}?#*%]+\.\w+)(?:\s+"[^"\n]*")?\s*\)/g, (_match, path: string) => { images.add(path); return ""; });
  if (LOADS_FILE.test(prose) || /`{3}|~{3}|!\[[^\]]*\]\(\s*<?(?!https?:|\/|data:|#)|^\s*\[[^\]]+\]:\s*<?\.{1,2}\//m.test(prose)) return undefined;
  return [...statements, ...[...images].map((path) => `import ${JSON.stringify(path)};`)].join("\n;\n");
}

/** One TypeScript source holding the component's scripts, or undefined when it cannot be read in full. */
export function componentScript(path: string, text: string): string | undefined {
  if (/\.mdx$/i.test(path)) return mdxScript(text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
  let markup = text.replace(/^\uFEFF/, "");
  const scripts: string[] = [];
  if (/\.astro$/i.test(path)) {
    const fence = /^\s*---([\s\S]*?)\n[ \t]*---/.exec(markup);
    if (fence) {
      scripts.push(fence[1]!);
      markup = markup.slice(fence[0].length);
    } else if (/^\s*---/m.test(markup)) return undefined;
  }
  const split = splitScripts(markup, /\.astro$/i.test(path));
  if (!split) return undefined;
  // A style's files become imports: one that names no file leaves the component unread, as any import does.
  const styles = new Set<string>();
  const rest = split.rest.replace(STYLE_FILE, (_match, _quote, sheet?: string, _urlQuote?: string, asset?: string) => {
    if (sheet ?? asset) styles.add((sheet ?? asset)!);
    return "";
  });
  if (LOADS_FILE.test(rest)) return undefined;
  scripts.push(...split.scripts);
  if (scripts.some((script) => /\bAstro\s*\.\s*glob\b/.test(script))) return undefined;
  // Each script is checked alone: joined, one could close a bracket another left open.
  if (!scripts.every((script) => parses(script, ts.ScriptKind.TS))) return undefined;
  return [...scripts, ...[...styles].map((path) => `import ${JSON.stringify(path)};`)].join("\n;\n");
}

const PREPROCESSOR_PACKAGE = /^(?:@sveltejs\/vite-plugin-svelte|@sveltejs\/kit\/vite|@astrojs\/svelte|svelte-preprocess|mdsvex)$/;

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

const MARKDOWN_PLUGINS = /^(?:remark-(?:gfm|frontmatter|mdx-frontmatter|math|breaks|emoji)|rehype-(?:slug|autolink-headings|katex|highlight|pretty-code))$/;

/** Whether a configuration can add imports to the MDX or mdsvex pages it compiles: a provider module, a layout,
 * or a Markdown plugin that is not known to leave imports alone. */
export function configurationAddsMarkdownImports(text: string, path = "vite.config.ts"): boolean {
  const code = ts.createPrinter({ removeComments: true }).printFile(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  if (/\bproviderImportSource\b|\bmdsvex\s*\(\s*(?:\w+\s*\)|[^)]*\blayout\b)/.test(code)) return true;
  if (!/\b(?:remark|rehype|recma)Plugins\b/.test(code)) return false;
  const plugins = [...code.matchAll(/\bimport\s+(\w+)\s+from\s+["']([^"']+)["']/g)];
  const known = new Set(plugins.filter(([, , from]) => MARKDOWN_PLUGINS.test(from!)).map(([, name]) => name));
  return [...code.matchAll(/\b(?:remark|rehype|recma)Plugins\b(\s*:\s*\[((?:[^[\]]|\[[^[\]]*\])*)\])?/g)].some(([, list, items]) => !list
    || items!.replace(/\[\s*(\w+)\s*,[^\]]*\]/g, "$1").split(",").map((item) => item.trim()).some((item) => item && !known.has(item)));
}

/** Framework modules that load no repository file. `astro:content`, `astro:actions` and `astro:db` do, and so
 * may any `virtual:` module whose plugin DiffCI does not know. `astro:container` loads the renderer packages it is given. `~icons/` (unplugin-icons) serves installed icon
 * sets; a repository's own icon is an asset no import names, which falls back by itself. */
export const FRAMEWORK_MODULE = /^(?:\$app\/|\$env\/|\$service-worker$|astro:(?:assets|transitions|middleware|i18n|env|components|container)(?:\/|$)|(?:svelte|astro)(?:\/|$)|virtual:(?:pwa-|icons\/|uno\.css$)|~icons\/)/;
/** SvelteKit and Astro write these type-only modules; they have no runtime code. */
export const GENERATED_TYPES = /^\.{1,2}\/(?:\.\.\/)*\$types(?:\.js)?$/;
