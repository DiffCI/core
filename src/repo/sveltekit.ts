// SPDX-License-Identifier: MIT
/**
 * What SvelteKit does without an import naming it (#585): the aliases it writes to a generated tsconfig that
 * is not committed, and the files its router loads for a page.
 *
 * Configuration is read as text with the TypeScript parser and never executed. Anything that is not stated
 * literally gives a reason instead of a guess.
 */
import { posix } from "node:path";
import ts from "typescript";

export const SVELTE_CONFIG = /(?:^|\/)svelte\.config\.[cm]?[jt]s$/;

const nameOf = (node: ts.ObjectLiteralElementLike) => node.name && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) ? node.name.text : undefined;

function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression;
  return expression;
}

/** The object literal a configuration file exports, directly or through one top-level `const`; undefined when
 * it is anything else, or when a spread could add properties to it. */
export function exportedConfigObject(sourceFile: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  const exported = sourceFile.statements.find((statement): statement is ts.ExportAssignment => ts.isExportAssignment(statement));
  if (!exported) return undefined;
  let value = unwrap(exported.expression);
  if (ts.isIdentifier(value)) {
    const name = value.text;
    const declaration = sourceFile.statements.filter(ts.isVariableStatement)
      .filter((statement) => statement.declarationList.flags & ts.NodeFlags.Const)
      .flatMap((statement) => [...statement.declarationList.declarations])
      .find((item) => ts.isIdentifier(item.name) && item.name.text === name);
    if (!declaration?.initializer) return undefined;
    value = unwrap(declaration.initializer);
  }
  return ts.isObjectLiteralExpression(value) && !value.properties.some(ts.isSpreadAssignment) ? value : undefined;
}

/** A property's value: undefined when absent, "unknown" when present in a form the text does not settle. */
function objectProperty(object: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralExpression | "unknown" | undefined {
  const property = object.properties.find((item) => nameOf(item) === name);
  if (!property) return object.properties.some((item) => ts.isSpreadAssignment(item) || nameOf(item) === undefined) ? "unknown" : undefined;
  const value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : undefined;
  return value && ts.isObjectLiteralExpression(value) ? value : "unknown";
}

/** A path relative to the project: a string, or `resolve("./src/x")`, which starts from the same directory. */
function literalPath(expression: ts.Expression): string | undefined {
  const value = unwrap(expression);
  if (ts.isStringLiteralLike(value)) return value.text;
  if (ts.isCallExpression(value) && value.arguments.length === 1 && /^(?:path\.)?resolve$/.test(value.expression.getText())) return literalPath(value.arguments[0]!);
  return undefined;
}

export interface SvelteKitAliases {
  /** As in the generated configuration: each alias, and each alias with `/*`, to a project-relative path. */
  paths: Record<string, string>;
  /** Why the aliases are not known. */
  unknown?: string;
}

/** Whether a Vite configuration uses SvelteKit's plugin. */
export const usesSvelteKitPlugin = (text: string) => /\bsveltekit\s*\(/.test(text);

/** The arguments of every `sveltekit()` call in a Vite configuration, which can be a function or build a list. */
function pluginArguments(sourceFile: ts.SourceFile): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "sveltekit") found.push(...node.arguments);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/**
 * The path aliases SvelteKit generates for a project: `$lib`, and the ones its `alias` option states. `configs`
 * holds the project's own `svelte.config.*` and `vite.config.*` files and their text. SvelteKit 2 reads `kit` in
 * `svelte.config.js`; SvelteKit 3 takes the same options, without `kit`, as the argument of its Vite plugin. It no
 * longer defines `$lib`, and then nothing imports it.
 */
export function svelteKitAliases(configs: readonly { path: string; text: string }[]): SvelteKitAliases {
  const aliases: Record<string, string> = { $lib: "src/lib" };
  /** Reads `alias` and `files.lib`; returns why they are not known. */
  const read = (options: ts.ObjectLiteralExpression): string | undefined => {
    const files = objectProperty(options, "files"), alias = objectProperty(options, "alias");
    if (files === "unknown") return "computes SvelteKit's `files`";
    if (alias === "unknown") return "computes SvelteKit's `alias`";
    const lib = files?.properties.find((item) => nameOf(item) === "lib");
    if (lib) {
      const value = ts.isPropertyAssignment(lib) ? literalPath(lib.initializer) : undefined;
      if (value === undefined) return "computes SvelteKit's `files.lib`";
      aliases.$lib = value;
    }
    for (const item of alias?.properties ?? []) {
      const name = nameOf(item);
      const value = ts.isPropertyAssignment(item) ? literalPath(item.initializer) : undefined;
      if (name === undefined || value === undefined) return "computes a path in SvelteKit's `alias`";
      aliases[name] = value;
    }
    return undefined;
  };
  for (const { path, text } of configs) {
    const sourceFile = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const options: (ts.Expression | undefined)[] = [];
    if (SVELTE_CONFIG.test(path)) {
      const config = exportedConfigObject(sourceFile);
      if (!config) return { paths: {}, unknown: `${path} does not export a plain object` };
      const kit = objectProperty(config, "kit");
      if (kit === "unknown") return { paths: {}, unknown: `${path} computes its \`kit\` options` };
      options.push(kit);
    } else options.push(...pluginArguments(sourceFile).map(unwrap));
    for (const value of options) {
      if (!value) continue;
      const why = ts.isObjectLiteralExpression(value) ? read(value) : "computes the options of the sveltekit() plugin";
      if (why) return { paths: {}, unknown: `${path} ${why}` };
    }
  }
  const paths: Record<string, string> = {};
  for (const [name, target] of Object.entries(aliases)) {
    paths[name] = target;
    if (!name.endsWith("/*") && !target.endsWith("/*")) paths[`${name}/*`] = `${target.replace(/\/$/, "")}/*`;
  }
  return { paths };
}

/** The generated configurations a SvelteKit 2 or 3 project extends, relative to the project. */
export const GENERATED_CONFIGS = [".svelte-kit/tsconfig.json", "node_modules/$app/tsconfig.json"];

/** Whether a tsconfig extends the configuration SvelteKit generates, and nothing else. */
export function extendsSvelteKitConfig(config: unknown): boolean {
  const raw = (config as { extends?: unknown } | undefined)?.extends;
  const entries = Array.isArray(raw) ? raw : [raw];
  return entries.length === 1 && typeof entries[0] === "string" && /(?:^|\/)\.svelte-kit\/tsconfig(?:\.json)?$|^\$app\/tsconfig(?:\.json)?$/.test(entries[0]);
}

const ROUTE_FILE = /(?:^|\/)\+(page|layout|error)(?:@[^/]*)?(\.svelte|(?:\.server)?\.[jt]s)$/;

/**
 * Whether SvelteKit's router loads `file` with the route component `component`, which names no such import:
 * the component's own `load` functions, and every layout in its directory or above with theirs. A
 * `+page@group.svelte` skips some of those layouts; linking them all can only select more tests.
 */
function routerLoads(component: string, file: string): boolean {
  const from = ROUTE_FILE.exec(component), to = ROUTE_FILE.exec(file);
  if (!from || !to || from[2] !== ".svelte" || component === file) return false;
  const directory = posix.dirname(component), target = posix.dirname(file);
  if (to[1] === "layout") return directory === target || directory.startsWith(`${target}/`);
  return directory === target && to[1] === from[1] && to[2] !== ".svelte";
}

/** The files a route component loads through the router, from an index of the route files by directory. */
export function routeCompanions(component: string, routeFiles: ReadonlyMap<string, readonly string[]>): string[] {
  if (!ROUTE_FILE.test(component)) return [];
  const found: string[] = [];
  for (let directory = posix.dirname(component); directory !== "."; directory = posix.dirname(directory)) {
    found.push(...(routeFiles.get(directory) ?? []).filter((file) => routerLoads(component, file)));
  }
  return found;
}

/** Route files by directory, for `routeCompanions`. */
export function routeFilesByDirectory(files: readonly string[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const file of files) if (ROUTE_FILE.test(file)) (index.get(posix.dirname(file)) ?? index.set(posix.dirname(file), []).get(posix.dirname(file))!).push(file);
  return index;
}

/** The route components that loaded a route file which is now gone. */
export function routeDependents(file: string, repositoryFiles: Iterable<string>): string[] {
  return ROUTE_FILE.test(file) ? [...repositoryFiles].filter((component) => routerLoads(component, file)).sort() : [];
}
