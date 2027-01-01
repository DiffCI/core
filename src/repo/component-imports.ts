// SPDX-License-Identifier: MIT
import { posix } from "node:path";

import { FRAMEWORK_MODULE } from "./component-scripts.js";

/** Components that import code DiffCI does not parse: a test's edge ends at the file (#584). */
export const UNREAD_COMPONENT = /\.(?:svelte|svx|astro|mdx)$/;

/** What an unread component may load, as far as its text shows. */
export interface ComponentMentions {
  /** Literal specifiers in an import position. One that cannot be resolved is a hidden dependency. */
  imports: string[];
  /** Every other quoted string shaped like a path (`<img src="./logo.svg">`, a stylesheet's `@import`).
   * It counts only when it names a repository file. */
  paths: string[];
  /** A load whose target the text does not state: `import(name)`, `import.meta.glob(...)`, `Astro.glob(...)`. */
  computed: boolean;
}

/**
 * Reads a component's text for the files it may load. This is a text scan, not a parser, so it only ever
 * decides that a change needs the full suite; it never selects or skips a test.
 */
export function componentMentions(text: string, path: string): ComponentMentions {
  const code = path.endsWith(".mdx") ? withoutFencedBlocks(text) : text;
  const imports = new Set<string>();
  for (const match of code.matchAll(/\b(?:from|import|(?:import|require) ?\()\s*(["'`])([^"'`\n]+)\1/g)) {
    if (!match[2]!.includes("${")) imports.add(match[2]!);
  }
  // Astro wraps an MDX page in the component its frontmatter names.
  const layout = path.endsWith(".mdx") ? /^---[^\S\n]*\r?\n(?:(?!---)[^\n]*\n)*?\s*layout:\s*["']?([^"'\s]+)/.exec(text)?.[1] : undefined;
  if (layout) imports.add(layout);
  const paths = new Set<string>();
  for (const match of text.matchAll(/["'`(=]([^"'`()\s=<>{}]+)/g)) {
    if (!imports.has(match[1]!) && /[./]/.test(match[1]!)) paths.add(match[1]!);
  }
  // A call written any other way, such as one with a comment before its argument, counts as computed.
  const computed = /\bimport\.meta\.glob|\bAstro\.glob\b/.test(code)
    || /\b(?:import|require) ?\((?!\s*(?:"[^"\n]+"|'[^'\n]+'|`[^`$\n]+`)\s*[,)])/.test(code);
  return { imports: [...imports], paths: [...paths], computed };
}

/** MDX without its fenced code blocks: an import shown there is an example, not a missing dependency. */
function withoutFencedBlocks(text: string): string {
  let fence = "";
  return text.split("\n").filter((line) => {
    const mark = /^(`{3,}|~{3,})/.exec(line.trim())?.[1];
    if (!fence) { fence = mark ?? ""; return !mark; }
    if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = "";
    return false;
  }).join("\n");
}

/** SvelteKit's `$lib` is `src/lib` of the enclosing app unless its configuration moves it. */
export function svelteKitLibPath(specifier: string, packageDirectory: string): string | undefined {
  return specifier === "$lib" || specifier.startsWith("$lib/") ? posix.join(packageDirectory, "src/lib", specifier.slice(5)) : undefined;
}

/** Modules a framework serves, which name no repository file. */
export function isFrameworkModule(specifier: string): boolean {
  return FRAMEWORK_MODULE.test(specifier) || /^(?:node:|https?:|data:)/.test(specifier);
}

/** A module a plugin or framework makes up, possibly from repository files it does not name (`virtual:posts`,
 * `astro:actions`). `astro:content` is modeled (#593). */
export function isUnknownVirtualModule(specifier: string): boolean {
  return /^(?:virtual|astro):/.test(specifier) && specifier !== "astro:content" && !FRAMEWORK_MODULE.test(specifier);
}
