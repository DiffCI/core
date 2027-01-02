import { isAbsolute, sep } from "node:path";
import ts from "typescript";
import type { DependencyEdgeKind } from "./types.js";

// Import extraction, kept apart from graph.ts so worker threads (import-refs-worker.ts) can load it
// without the rest of the graph builder. Everything here is a pure function of a file's text and parse
// options, which is what lets import-ref-extraction.ts run it off the main thread and cache its output.

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

export interface ImportRef {
  specifier: string;
  kind: DependencyEdgeKind;
  dynamic: boolean;
  /** A static import whose `with { type: "json" }` attribute declares it is data, not a source module. */
  jsonAsset?: boolean;
  computed?: boolean;
  /** For a computed load whose target set is still bounded by literal text: `` import(`./x/${a}.json`) ``
   * or `import.meta.glob("./x/*.json")`. `base` is the literal directory prefix (a specifier ending in
   * "/"); `regex` matches paths relative to it. Unresolvable patterns keep the load computed. */
  patterns?: { base: string; regex: string; negated: boolean; viteRoot?: boolean; astroContentBase?: boolean }[];
  /** A `glob({ pattern, base })` or `file(path)` loader imported from `astro/loaders` in an Astro content config. */
  astroContentGlob?: boolean;
  /** `import { type A, type B }` or `export { type A } from`: every specifier is inline `type`, so the
   * statement is erased unless the importer's tsconfig preserves imports (see `keepsTypeOnlyImports`). */
  inlineTypeOnly?: boolean;
  /** A `vi.mock("./x")` / `jest.mock("./x")` target. Vitest counts these as dependencies of the test;
   * an unresolvable one (a virtual or aliased module) is dropped rather than made unsafe. */
  mock?: boolean;
  /** A mock whose inline factory takes no parameter (`vi.mock("./x", () => ({}))`): the runner never loads the
   * real module for it. A factory that asks for the original by name has its own reference (`importActual`). */
  mockReplaced?: boolean;
  /** `require.resolve("x")` or `import.meta.resolve("x")`: the file is named, not loaded. Whoever gets the path
   * usually loads it, so one in a workspace package is a dependency; any other name is left alone (#625). */
  resolveOnly?: boolean;
  /** Runtime names an `import` statement binds (`default` for a default import); absent means the whole
   * module (namespace and side-effect imports, dynamic imports, require, mocks). */
  names?: string[];
  /** For `export ... from`: the names it forwards as [exported, imported] pairs, `star` for `export *`,
   * or `namespace` for `export * as ns`. */
  reexport?: { pairs?: [string, string][]; star?: boolean; namespace?: string };
  /** A computed load outside any function body (or in an immediately invoked one): it runs when the
   * module loads, so a test that merely loads the module may run it. */
  atLoad?: boolean;
  /** A computed `require`/`import` whose path is built from a `.json` file name (`join(dir, "package.json")`,
   * possibly through a resolver call): what it loads is data, so only a changed `.json` file can alter it (#482). */
  jsonOnly?: boolean;
  /** A computed load whose specifier is `process.env.X || "package-name"` (or `??`): the default names a
   * node_modules package, and the environment override is not source a change can touch (#482). */
  bareDefault?: boolean;
}

/** Test-runner calls whose literal first argument names a module the test depends on. */
const VI_MOCK_CALLS = new Set(["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock"]);
const JEST_MOCK_CALLS = new Set(["mock", "doMock", "unmock", "dontMock", "requireActual", "requireMock", "createMockFromModule"]);

const LAST_TOKEN = ts.SyntaxKind.LastToken;
const STRING_LITERAL = ts.SyntaxKind.StringLiteral;
const NO_SUBSTITUTION_TEMPLATE_LITERAL = ts.SyntaxKind.NoSubstitutionTemplateLiteral;
const IDENTIFIER = ts.SyntaxKind.Identifier;
const IMPORT_KEYWORD = ts.SyntaxKind.ImportKeyword;
const IMPORT_DECLARATION = ts.SyntaxKind.ImportDeclaration;
const IMPORT_EQUALS_DECLARATION = ts.SyntaxKind.ImportEqualsDeclaration;
const EXPORT_DECLARATION = ts.SyntaxKind.ExportDeclaration;
const EXTERNAL_MODULE_REFERENCE = ts.SyntaxKind.ExternalModuleReference;
const CALL_EXPRESSION = ts.SyntaxKind.CallExpression;
const PROPERTY_ACCESS_EXPRESSION = ts.SyntaxKind.PropertyAccessExpression;
const PARENTHESIZED_EXPRESSION = ts.SyntaxKind.ParenthesizedExpression;
const META_PROPERTY = ts.SyntaxKind.MetaProperty;
const BLOCK = ts.SyntaxKind.Block;
const SOURCE_FILE = ts.SyntaxKind.SourceFile;
const MODULE_BLOCK = ts.SyntaxKind.ModuleBlock;
const FUNCTION_DECLARATION = ts.SyntaxKind.FunctionDeclaration;
const VARIABLE_STATEMENT = ts.SyntaxKind.VariableStatement;

const FLAG_TYPE_NODE = 1;
const FLAG_FUNCTION_LIKE = 2;
const FLAG_STATEMENT_SCOPE = 4;
const FLAG_IMPORT_EXPORT_CALL = 8;
const FLAG_PROP_ACCESS = 16;

// Precomputed SyntaxKind flags built from TypeScript's own predicates so the fused AST walk
// dispatches with one table lookup per node instead of repeated ts.is* calls.
const KIND_FLAGS = (() => {
  const table = new Uint8Array(ts.SyntaxKind.Count);
  for (let kind = 0; kind < table.length; kind++) {
    const stub = { kind } as ts.Node;
    let flags = 0;
    if (ts.isTypeNode(stub)) flags |= FLAG_TYPE_NODE;
    if (ts.isFunctionLike(stub)) flags |= FLAG_FUNCTION_LIKE;
    table[kind] = flags;
  }
  table[BLOCK] |= FLAG_STATEMENT_SCOPE;
  table[SOURCE_FILE] |= FLAG_STATEMENT_SCOPE;
  table[MODULE_BLOCK] |= FLAG_STATEMENT_SCOPE;
  table[IMPORT_DECLARATION] |= FLAG_IMPORT_EXPORT_CALL;
  table[IMPORT_EQUALS_DECLARATION] |= FLAG_IMPORT_EXPORT_CALL;
  table[EXPORT_DECLARATION] |= FLAG_IMPORT_EXPORT_CALL;
  table[EXTERNAL_MODULE_REFERENCE] |= FLAG_IMPORT_EXPORT_CALL;
  table[CALL_EXPRESSION] |= FLAG_IMPORT_EXPORT_CALL;
  table[PROPERTY_ACCESS_EXPRESSION] |= FLAG_PROP_ACCESS;
  return table;
})();

// Necessary lexical guard: an Identifier with text "require" or "exports" must appear either
// as a whole word or via a Unicode escape (`\u...`) in the source text.
const MAY_CONTAIN_REQUIRE = /\brequire\b|\\u/;
const MAY_CONTAIN_EXPORTS = /\bexports\b|\\u/;

function isMockModuleCall(expression: ts.Expression): boolean {
  if (expression.kind !== PROPERTY_ACCESS_EXPRESSION) return false;
  const access = expression as ts.PropertyAccessExpression;
  if (access.expression.kind !== IDENTIFIER) return false;
  const receiver = (access.expression as ts.Identifier).text;
  return (receiver === "vi" && VI_MOCK_CALLS.has(access.name.text))
    || (receiver === "jest" && JEST_MOCK_CALLS.has(access.name.text));
}

/** `vi.mock(path, () => ({...}))`: without `importOriginal`, an automock or `{ spy: true }`, nothing loads `path`. */
function replacesModule(call: ts.CallExpression, sourceFile: ts.SourceFile): boolean {
  const method = (call.expression as ts.PropertyAccessExpression).name.text;
  if (method !== "mock" && method !== "doMock") return false;
  const factory = call.arguments[1];
  if (!factory || !(ts.isArrowFunction(factory) || ts.isFunctionExpression(factory)) || factory.parameters.length > 0) return false;
  return ts.isArrowFunction(factory) || !/\barguments\b|\\u/.test(factory.getText(sourceFile));
}

function isCommonJsExportsAccess(node: ts.PropertyAccessExpression): boolean {
  if (node.expression.kind !== IDENTIFIER) return false;
  const receiver = (node.expression as ts.Identifier).text;
  return receiver === "exports" || (receiver === "module" && node.name.text === "exports");
}

function allInlineType(elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[]): boolean {
  return elements.length > 0 && elements.every((element) => element.isTypeOnly);
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A specifier may omit the extension or name a directory's index module.
const OPTIONAL_MODULE_SUFFIX = "(?:\\.[A-Za-z0-9]+|/index\\.[A-Za-z0-9]+)?";

/** A specifier expression folded into literal text and unknown holes (`undefined`), adjacent text joined. */
type SpecifierParts = (string | undefined)[];

/** `const` bindings with an initializer, by name, for names the file binds exactly once. A name bound
 * twice anywhere (a parameter, a `let`, a second `const` in another scope) could mean either binding at
 * a given use, so it is left out and its uses stay unknown. */
function singleConstBindings(sourceFile: ts.SourceFile): Map<string, ts.Expression> {
  const counts = new Map<string, number>();
  const consts = new Map<string, ts.Expression>();
  const count = (name: ts.BindingName | undefined) => {
    if (!name) return;
    if (ts.isIdentifier(name)) { counts.set(name.text, (counts.get(name.text) ?? 0) + 1); return; }
    for (const element of name.elements) if (!ts.isOmittedExpression(element)) count(element.name);
  };
  // Source files parsed by the Program have no parent pointers, so `const` is read from the list.
  const visit = (node: ts.Node) => {
    if (node.kind <= LAST_TOKEN) return;
    if (ts.isVariableDeclarationList(node)) {
      const isConst = (node.flags & ts.NodeFlags.Const) !== 0;
      for (const declaration of node.declarations) {
        if (isConst && ts.isIdentifier(declaration.name) && declaration.initializer) consts.set(declaration.name.text, declaration.initializer);
      }
    } else if (ts.isVariableDeclaration(node)) count(node.name);
    else if (ts.isParameter(node) || ts.isBindingElement(node)) count(node.name);
    else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isFunctionExpression(node)) && node.name) count(node.name);
    else if (ts.isImportClause(node) && node.name) count(node.name);
    else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) count(node.name);
    else if (ts.isImportEqualsDeclaration(node)) count(node.name);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  for (const name of consts.keys()) if (counts.get(name) !== 1) consts.delete(name);
  return consts;
}

/** Folds string concatenation, templates and single `const` bindings (2026-11-06: LobeHub's
 * `import('./genServerAiProviderConfig?v=' + Date.now())` and `const modulePath = '../x' + '.mts'`
 * made both tests COMPUTED_IMPORT selections on every commit). Anything else is an unknown hole. */
function specifierParts(expression: ts.Expression, consts: ReadonlyMap<string, ts.Expression>, depth = 0): SpecifierParts {
  const join = (parts: SpecifierParts): SpecifierParts => {
    const joined: SpecifierParts = [];
    for (const part of parts) {
      const last = joined.length - 1;
      if (typeof part === "string" && typeof joined[last] === "string") joined[last] += part;
      else if (part !== undefined || joined[last] !== undefined || last < 0) joined.push(part);
    }
    return joined;
  };
  if (depth > 8) return [undefined];
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return [expression.text];
  if (ts.isParenthesizedExpression(expression)) return specifierParts(expression.expression, consts, depth + 1);
  if (ts.isTemplateExpression(expression)) {
    return join([expression.head.text, ...expression.templateSpans.flatMap((span) => [...specifierParts(span.expression, consts, depth + 1), span.literal.text])]);
  }
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = specifierParts(expression.left, consts, depth + 1);
    // `+` concatenates only when one side is a string; two unknowns could be a numeric sum.
    if (!left.some((part) => typeof part === "string")) {
      const right = specifierParts(expression.right, consts, depth + 1);
      return right.some((part) => typeof part === "string") ? join([...left, ...right]) : [undefined];
    }
    return join([...left, ...specifierParts(expression.right, consts, depth + 1)]);
  }
  if (ts.isIdentifier(expression)) {
    const initializer = consts.get(expression.text);
    if (initializer) return specifierParts(initializer, consts, depth + 1);
  }
  // `url.href` or `url.toString()` of a URL resolved against the importer's own location names the same file
  // as a relative specifier (Paperclip, 2026-11-12: server/src/vendor/paperclip-runner/index.ts does
  // `const sourceUrl = new URL("../../../../packages/paperclip-runner/src/index.ts", import.meta.url);
  // await import(sourceUrl.href)`, and about 1,900 tests were selected for every change through it).
  const urlTarget = ts.isPropertyAccessExpression(expression) && expression.name.text === "href" ? expression.expression
    : ts.isCallExpression(expression) && expression.arguments.length === 0 && ts.isPropertyAccessExpression(expression.expression)
      && expression.expression.name.text === "toString" ? expression.expression.expression : undefined;
  if (urlTarget) {
    const relativeParts = moduleRelativeUrlParts(urlTarget, consts, depth + 1);
    if (relativeParts) return join(relativeParts);
  }
  return [undefined];
}

/** The specifier parts of `new URL(<parts>, import.meta.url)`, directly or through a single `const`, as a
 * relative specifier ("x.ts" becomes "./x.ts"). Undefined for any other base, or a first argument that is
 * absolute, has a scheme, starts with an unknown part or carries a fragment. */
function moduleRelativeUrlParts(expression: ts.Expression, consts: ReadonlyMap<string, ts.Expression>, depth: number): SpecifierParts | undefined {
  if (depth > 8) return undefined;
  while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
  if (ts.isIdentifier(expression)) {
    const initializer = consts.get(expression.text);
    return initializer ? moduleRelativeUrlParts(initializer, consts, depth + 1) : undefined;
  }
  if (!ts.isNewExpression(expression) || !ts.isIdentifier(expression.expression) || expression.expression.text !== "URL"
    || expression.arguments?.length !== 2 || consts.has("URL")) return undefined;
  const base = expression.arguments[1]!;
  if (!(ts.isPropertyAccessExpression(base) && base.name.text === "url" && ts.isMetaProperty(base.expression)
    && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword)) return undefined;
  const parts = specifierParts(expression.arguments[0]!, consts, depth + 1);
  const head = parts[0];
  if (typeof head !== "string" || head === "" || head.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(head)
    || parts.some((part) => typeof part === "string" && part.includes("#"))) return undefined;
  return head.startsWith("./") || head.startsWith("../") ? parts : [`./${head}`, ...parts.slice(1)];
}

/** A folded specifier: its literal text, or the patterns bounding it. A query (`?v=...`) selects no file
 * of its own: Vite and Node strip it before resolving, so text after the first `?` is dropped. */
function foldedSpecifier(parts: SpecifierParts): { literal: string } | { patterns: ImportRef["patterns"] } {
  const cut: SpecifierParts = [];
  for (const part of parts) {
    if (typeof part === "string" && part.includes("?")) { cut.push(part.slice(0, part.indexOf("?"))); break; }
    cut.push(part);
  }
  if (cut.every((part) => typeof part === "string")) return { literal: cut.join("") };
  const head = typeof cut[0] === "string" ? cut[0] : "";
  const slash = head.lastIndexOf("/");
  if (slash < 0) return { patterns: undefined };
  // A hole can hold "/" so it matches across directories, which can only over-select.
  const regex = escapeRegex(head.slice(slash + 1)) + cut.slice(1).map((part) => part === undefined ? ".*" : escapeRegex(part)).join("");
  return { patterns: [{ base: head.slice(0, slash + 1), regex: `${regex}${OPTIONAL_MODULE_SUFFIX}`, negated: false }] };
}

/** One Vite `import.meta.glob` pattern; `[...]` classes are not translated and keep the load computed. */
function globPattern(glob: string): NonNullable<ImportRef["patterns"]>[number] | undefined {
  const negated = glob.startsWith("!");
  const body = negated ? glob.slice(1) : glob;
  const firstWild = body.search(/[*?{[]/);
  const cut = body.lastIndexOf("/", firstWild < 0 ? body.length : firstWild);
  if (cut < 0 || body.includes("[")) return undefined;
  // Brace alternatives are globs too (`{index,*-icon}.ts`); escaping them as literals matched only the
  // literal ones and dropped the rest. Nested braces are not translated and keep the load computed.
  const translate = (text: string): string | undefined => {
    let regex = "";
    for (let i = 0; i < text.length; i++) {
      const char = text[i]!;
      if (text.startsWith("**/", i)) { regex += "(?:.*/)?"; i += 2; }
      else if (text.startsWith("**", i)) { regex += ".*"; i += 1; }
      else if (char === "*") regex += "[^/]*";
      else if (char === "?") regex += "[^/]";
      else if (char === "{") {
        const close = text.indexOf("}", i);
        if (close < 0 || text.slice(i + 1, close).includes("{")) return undefined;
        const alternatives = text.slice(i + 1, close).split(",").map(translate);
        if (alternatives.some((alternative) => alternative === undefined)) return undefined;
        regex += `(?:${alternatives.join("|")})`;
        i = close;
      } else if (char === "}") return undefined;
      else regex += escapeRegex(char);
    }
    return regex;
  };
  const regex = translate(body.slice(cut + 1));
  if (regex === undefined) return undefined;
  // Vite resolves a glob starting with "/" from its project root, not the filesystem root.
  return { base: body.slice(0, cut + 1), regex, negated, ...(body.startsWith("/") ? { viteRoot: true } : {}) };
}

function isImportMetaGlob(expression: ts.Expression): boolean {
  if (expression.kind !== PROPERTY_ACCESS_EXPRESSION) return false;
  const access = expression as ts.PropertyAccessExpression;
  if (access.expression.kind !== META_PROPERTY || (access.expression as ts.MetaProperty).keywordToken !== IMPORT_KEYWORD) return false;
  const name = access.name.text;
  return name === "glob" || name === "globEager";
}

/** `require.resolve` (not a local `require`, which the caller checks) or `import.meta.resolve`. */
function isResolveCall(expression: ts.Expression, requireShadowed: boolean): boolean {
  if (expression.kind !== PROPERTY_ACCESS_EXPRESSION) return false;
  const access = expression as ts.PropertyAccessExpression;
  if (access.name.text !== "resolve") return false;
  if (access.expression.kind === IDENTIFIER) return !requireShadowed && (access.expression as ts.Identifier).text === "require";
  return access.expression.kind === META_PROPERTY && (access.expression as ts.MetaProperty).keywordToken === IMPORT_KEYWORD;
}

/** Where Astro looks for the content config, under `src/` or the directory a project's `srcDir` names. */
export const ASTRO_CONTENT_CONFIG = /(?:^|\/)content(?:\.config|\/config)\.[cm]?[jt]s$/;

/** Local bindings that are definitely a loader from `astro/loaders`, rather than an unrelated helper of that name. */
function astroContentLoaderBindings(sourceFile: ts.SourceFile): Map<string, "glob" | "file"> {
  const bindings = new Map<string, "glob" | "file">();
  if (!ASTRO_CONTENT_CONFIG.test(toPosix(sourceFile.fileName))) return bindings;
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== "astro/loaders") continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;
    for (const element of clause.namedBindings.elements) {
      const loader = (element.propertyName ?? element.name).text;
      if (!element.isTypeOnly && (loader === "glob" || loader === "file")) bindings.set(element.name.text, loader);
    }
  }
  return bindings;
}

function staticString(expression: ts.Expression, consts: ReadonlyMap<string, ts.Expression>): string | undefined {
  const parts = specifierParts(expression, consts);
  return parts.every((part) => typeof part === "string") ? parts.join("") : undefined;
}

/** Bounded patterns for Astro's root-relative content-collection `glob({ pattern, base })` loader. */
function astroContentGlobPatterns(
  argument: ts.Expression,
  consts: ReadonlyMap<string, ts.Expression>,
): NonNullable<ImportRef["patterns"]> | undefined {
  if (!ts.isObjectLiteralExpression(argument)) return undefined;
  let patternExpression: ts.Expression | undefined;
  let baseExpression: ts.Expression | undefined;
  for (const property of argument.properties) {
    let name: string | undefined;
    let initializer: ts.Expression | undefined;
    if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
      name = property.name.text;
      initializer = property.initializer;
    } else if (ts.isShorthandPropertyAssignment(property)) {
      name = property.name.text;
      initializer = property.name;
    } else {
      // An unrelated method/getter is not part of the loader's file set. A spread, computed key, or
      // a non-data `pattern`/`base` can replace one at runtime and must stay unresolved.
      if ((ts.isMethodDeclaration(property) || ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property))
        && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
        && property.name.text !== "pattern" && property.name.text !== "base") continue;
      return undefined;
    }
    if (name === "pattern") {
      if (patternExpression) return undefined;
      patternExpression = initializer;
    } else if (name === "base") {
      if (baseExpression) return undefined;
      baseExpression = initializer;
    }
  }
  if (!patternExpression || !baseExpression) return undefined;
  const base = staticString(baseExpression, consts)?.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!base || isAbsolute(base) || ["*", "?", "{", "}", "[", "]"].some((character) => base.includes(character))) return undefined;
  const patternExpressions = ts.isArrayLiteralExpression(patternExpression) ? [...patternExpression.elements] : [patternExpression];
  const patterns: NonNullable<ImportRef["patterns"]> = [];
  for (const patternExpression of patternExpressions) {
    if (!ts.isExpression(patternExpression)) return undefined;
    const pattern = staticString(patternExpression, consts)?.replace(/\\/g, "/");
    const negated = pattern?.startsWith("!") ?? false;
    const body = negated ? pattern!.slice(1) : pattern;
    if (!body || isAbsolute(body) || body.startsWith("/")) return undefined;
    const parsed = globPattern(`${negated ? "!" : ""}${base}/${body.replace(/^\.\//, "")}`);
    if (!parsed) return undefined;
    patterns.push({ ...parsed, astroContentBase: true });
  }
  return patterns.length ? patterns : undefined;
}

/** The one root-relative file Astro's `file(path)` loader reads. */
function astroContentFilePatterns(argument: ts.Expression, consts: ReadonlyMap<string, ts.Expression>): NonNullable<ImportRef["patterns"]> | undefined {
  const path = staticString(argument, consts)?.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path || isAbsolute(path) || path.startsWith("/")) return undefined;
  const cut = path.lastIndexOf("/") + 1;
  return [{ base: path.slice(0, cut), regex: escapeRegex(path.slice(cut)), negated: false, astroContentBase: true }];
}

/**
 * Whether `require` at this call names a local binding rather than the module loader, as in an
 * assertion helper `const require = (condition, code) => ...`. Such calls load nothing, so treating
 * their arguments as computed specifiers made every delta in one dogfood repository UNSAFE. A local
 * `require` initialised from `createRequire(...)` is the loader and is not a shadow. Scopes are
 * tracked during the walk: source files parsed by the Program have no parent pointers.
 */
function isRequireIdentifier(name: ts.BindingName | ts.Identifier | undefined): boolean {
  return name !== undefined && name.kind === IDENTIFIER && (name as ts.Identifier).text === "require";
}

function isCreateRequireCall(init: ts.Expression | undefined): boolean {
  return init !== undefined && init.kind === CALL_EXPRESSION
    && (init as ts.CallExpression).expression.kind === IDENTIFIER
    && ((init as ts.CallExpression).expression as ts.Identifier).text === "createRequire";
}

function statementsShadowRequire(statements: ts.NodeArray<ts.Statement>): boolean {
  for (let i = 0; i < statements.length; i++) {
    const statement = statements[i]!;
    if (statement.kind === FUNCTION_DECLARATION) {
      if (isRequireIdentifier((statement as ts.FunctionDeclaration).name)) return true;
    } else if (statement.kind === VARIABLE_STATEMENT) {
      const declarations = (statement as ts.VariableStatement).declarationList.declarations;
      for (let j = 0; j < declarations.length; j++) {
        const declaration = declarations[j]!;
        if (isRequireIdentifier(declaration.name) && !isCreateRequireCall(declaration.initializer)) return true;
      }
    }
  }
  return false;
}

function parametersShadowRequire(parameters: ts.NodeArray<ts.ParameterDeclaration>): boolean {
  for (let i = 0; i < parameters.length; i++) {
    if (isRequireIdentifier(parameters[i]!.name)) return true;
  }
  return false;
}


/** Every expression assigned to each identifier name in the file: declarations with an initializer and
 * `name = expr`. Scopes are ignored on purpose: a shadowing name only adds more expressions, and a load
 * counts as JSON-only or defaulted only when every one of them qualifies. */
function nameAssignments(sourceFile: ts.SourceFile): Map<string, ts.Expression[]> {
  const found = new Map<string, ts.Expression[]>();
  const add = (name: string, expression: ts.Expression) => {
    const list = found.get(name);
    if (list) list.push(expression);
    else found.set(name, [expression]);
  };
  const walk = (node: ts.Node) => {
    if (node.kind <= LAST_TOKEN) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) add(node.name.text, node.initializer);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) add(node.left.text, node.right);
    ts.forEachChild(node, walk);
  };
  walk(sourceFile);
  return found;
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current)) current = current.expression;
  return current;
}

/** `join`, `path.join`, `path.posix.join`: the dotted name of a plain identifier or property chain. Program
 * source files have no parent pointers, so `getText()` is unavailable here. */
function calleeName(expression: ts.Expression): string {
  const node = unwrapExpression(expression);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return `${calleeName(node.expression)}.${node.name.text}`;
  return "";
}

const PATH_BUILDERS = new Set(["join", "resolve", "path.join", "path.resolve", "posix.join", "path.posix.join"]);

/** Whether a path expression ends in a literal `.json` file name. A call that receives such a path is
 * treated as returning it (a workspace resolver such as `ResolveFromWorkspace(join(name, "package.json"))`),
 * which is the one judgement here that cannot be proved from the call site. */
function jsonPathExpression(expression: ts.Expression, assignments: Map<string, ts.Expression[]>, seen = new Set<string>(), depth = 0): boolean {
  if (depth > 8) return false;
  const node = unwrapExpression(expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text.endsWith(".json");
  if (ts.isTemplateExpression(node)) return node.templateSpans.length > 0 && node.templateSpans[node.templateSpans.length - 1]!.literal.text.endsWith(".json");
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return jsonPathExpression(node.right, assignments, seen, depth + 1);
  if (ts.isCallExpression(node)) {
    const args = node.arguments;
    if (args.length === 0) return false;
    const callee = calleeName(node.expression);
    if (PATH_BUILDERS.has(callee)) return jsonPathExpression(args[args.length - 1]!, assignments, seen, depth + 1);
    return args.some((arg) => jsonPathExpression(arg, assignments, seen, depth + 1));
  }
  if (ts.isIdentifier(node)) {
    if (seen.has(node.text)) return true;
    const list = assignments.get(node.text);
    if (!list || list.length === 0) return false;
    const next = new Set(seen).add(node.text);
    return list.every((item) => jsonPathExpression(item, assignments, next, depth + 1));
  }
  return false;
}

const BARE_PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/[\w.-]+)*$/i;

function isProcessEnvAccess(node: ts.Expression): boolean {
  const target = unwrapExpression(node);
  const base = ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target) ? unwrapExpression(target.expression) : undefined;
  return !!base && ts.isPropertyAccessExpression(base) && ts.isIdentifier(base.expression) && base.expression.text === "process" && base.name.text === "env";
}

/** `process.env.X || "pkg"` or `process.env[NAME] ?? "pkg"`, directly or through a variable. */
function envOrBarePackage(expression: ts.Expression, assignments: Map<string, ts.Expression[]>, seen = new Set<string>()): boolean {
  const node = unwrapExpression(expression);
  if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
    const fallback = unwrapExpression(node.right);
    return isProcessEnvAccess(node.left) && (ts.isStringLiteral(fallback) || ts.isNoSubstitutionTemplateLiteral(fallback)) && BARE_PACKAGE_NAME.test(fallback.text);
  }
  if (ts.isIdentifier(node) && !seen.has(node.text)) {
    const list = assignments.get(node.text);
    const next = new Set(seen).add(node.text);
    return !!list && list.length > 0 && list.every((item) => envOrBarePackage(item, assignments, next));
  }
  return false;
}

export function extractImportRefs(sourceFile: ts.SourceFile): ImportRef[] {
  return extractFromSourceFile(sourceFile).refs;
}

/** A `with { type: "json" }` import is an asset dependency even if a build task has not generated it yet. */
function jsonImportAttribute(node: ts.ImportDeclaration): boolean {
  return node.attributes?.elements.some((attribute) => {
    const name = ts.isIdentifier(attribute.name) || ts.isStringLiteral(attribute.name) ? attribute.name.text : "";
    return name === "type" && ts.isStringLiteral(attribute.value) && attribute.value.text === "json";
  }) === true;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  if (!modifiers) return false;
  for (let i = 0; i < modifiers.length; i++) if (modifiers[i]!.kind === kind) return true;
  return false;
}

function collectTopLevelExports(sourceFile: ts.SourceFile): { locals: Set<string>; opaque: boolean } {
  const locals = new Set<string>();
  let opaque = false;
  for (const st of sourceFile.statements) {
    if (ts.isExportDeclaration(st)) {
      if (!st.moduleSpecifier && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) if (!el.isTypeOnly) locals.add(el.name.text);
      }
    } else if (ts.isExportAssignment(st)) {
      locals.add("default");
      if (st.isExportEquals) opaque = true;
    } else if (hasModifier(st, ts.SyntaxKind.ExportKeyword)) {
      if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) continue;
      if (hasModifier(st, ts.SyntaxKind.DefaultKeyword)) locals.add("default");
      else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) locals.add(d.name.text);
          else opaque = true;
        }
      } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st) || ts.isModuleDeclaration(st)) && st.name && ts.isIdentifier(st.name)) {
        locals.add(st.name.text);
      } else opaque = true;
    }
  }
  return { locals, opaque };
}

/**
 * Runtime names a module defines itself, for export-level selection. `opaque` when they cannot be listed
 * (CommonJS `module.exports`/`exports.x`, `export =`, destructured `export const { a } = ...`): an import of
 * such a module always counts as the whole module.
 */
export function exportedLocals(sourceFile: ts.SourceFile): { locals: string[]; opaque: boolean } {
  const { locals, opaque: initialOpaque } = collectTopLevelExports(sourceFile);
  let opaque = initialOpaque;
  if (!opaque && MAY_CONTAIN_EXPORTS.test(sourceFile.text)) {
    const visit = (node: ts.Node): void => {
      if (opaque || node.kind <= LAST_TOKEN) return;
      if (node.kind === PROPERTY_ACCESS_EXPRESSION && isCommonJsExportsAccess(node as ts.PropertyAccessExpression)) {
        opaque = true;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { locals: [...locals].sort(), opaque };
}

/** A string that reads as a relative path to a code file: `./x`, `../x`, or a relative path ending in a code
 * extension (`config.ts`, `jobs/handler.js`). */
const PATH_LITERAL = /^(?:\.{1,2}\/[^\s:*?"<>|]+|(?:[\w@.-]+\/)*[\w@.-]+\.[cm]?[jt]sx?)$/;

/**
 * Strings that name a code file by path, outside import and require specifiers, which already are edges
 * (2026-11-10). payloadcms/payload's integration tests pass `{ config: './config.ts' }` to a helper that
 * `import()`s it; the string is the only trace of that dependency. Type positions are skipped.
 */
export function extractPathLiterals(sourceFile: ts.SourceFile): string[] {
  return extractFromSourceFile(sourceFile).pathLiterals;
}

/** The options TypeScript's Program hands its host for one root file. Parsing with the same options
 * yields the same tree the Program would have built for it. */
export interface ParseOptions {
  languageVersion: ts.ScriptTarget;
  impliedNodeFormat?: ts.ResolutionMode;
  jsDocParsingMode?: ts.JSDocParsingMode;
}

/** Everything the graph reads from a file's syntax tree; it keeps no trees. */
export interface ExtractedImports {
  refs: ImportRef[];
  /** Count of `/// <reference path>` directives (scoped Vue suites refuse files that have any). */
  referencedFiles: number;
  /** Runtime names the module defines itself (see exportedLocals). */
  locals: string[];
  opaque: boolean;
  /** Strings that name a code file by path (see extractPathLiterals). */
  pathLiterals: string[];
}

/** Extracts imports, exported locals/CommonJS opaqueness, and path literals in a single AST pass. */
export function extractFromSourceFile(sourceFile: ts.SourceFile): ExtractedImports {
  const { locals, opaque: initialOpaque } = collectTopLevelExports(sourceFile);
  let opaque = initialOpaque;
  const refs: ImportRef[] = [];
  const pathLiterals = new Set<string>();

  const astroLoaders = astroContentLoaderBindings(sourceFile);
  const hasAstroLoaders = astroLoaders.size > 0;
  const mayContainRequire = MAY_CONTAIN_REQUIRE.test(sourceFile.text);
  let activeMask = FLAG_TYPE_NODE | FLAG_FUNCTION_LIKE | FLAG_IMPORT_EXPORT_CALL;
  if (mayContainRequire) activeMask |= FLAG_STATEMENT_SCOPE;
  if (!opaque && MAY_CONTAIN_EXPORTS.test(sourceFile.text)) activeMask |= FLAG_PROP_ACCESS;

  let assignments: Map<string, ts.Expression[]> | undefined;
  let consts: Map<string, ts.Expression> | undefined;
  let shadowDepth = 0;
  let typeDepth = 0;

  // A function body runs when called, not when the module loads; an immediately invoked one runs at load.
  // Program source files have no parent pointers, so a call marks the function it invokes on the way down.
  let functionDepth = 0;
  let invokedAtOnce: Set<ts.Node> | undefined;
  // Direct module-specifier / mock-target literal of the current parent node, excluded from pathLiterals.
  let skipLiteral: ts.Node | undefined;

  function visit(node: ts.Node): void {
    const kind = node.kind;
    if (kind <= LAST_TOKEN) {
      if (typeDepth === 0 && (kind === STRING_LITERAL || kind === NO_SUBSTITUTION_TEMPLATE_LITERAL) && node !== skipLiteral) {
        const text = (node as ts.StringLiteralLike).text;
        if (text.length >= 3 && text.length < 300 && text.includes(".") && PATH_LITERAL.test(text)) pathLiterals.add(text);
      }
      return;
    }

    const flags = (KIND_FLAGS[kind] ?? 0) & activeMask;
    if (flags === 0) {
      ts.forEachChild(node, visit);
      return;
    }

    let shadows = false;
    if (mayContainRequire) {
      if (flags & FLAG_STATEMENT_SCOPE) {
        shadows = statementsShadowRequire((node as ts.Block | ts.SourceFile | ts.ModuleBlock).statements);
      } else if (flags & FLAG_FUNCTION_LIKE) {
        shadows = parametersShadowRequire((node as ts.SignatureDeclaration).parameters);
      }
      if (shadows) shadowDepth++;
    }

    const isType = (flags & FLAG_TYPE_NODE) !== 0;
    if (isType) typeDepth++;

    const isFunction = (flags & FLAG_FUNCTION_LIKE) !== 0;
    const body = isFunction && !(invokedAtOnce !== undefined && invokedAtOnce.has(node));
    if (body) functionDepth++;

    let prevSkip: ts.Node | undefined;
    let changedSkip = false;

    if (flags & FLAG_PROP_ACCESS) {
      if (isCommonJsExportsAccess(node as ts.PropertyAccessExpression)) {
        opaque = true;
        activeMask &= ~FLAG_PROP_ACCESS;
      }
    } else if (flags & FLAG_IMPORT_EXPORT_CALL) {
      if (kind === CALL_EXPRESSION) {
        const call = node as ts.CallExpression;
        let callee: ts.Expression = call.expression;
        while (callee.kind === PARENTHESIZED_EXPRESSION) callee = (callee as ts.ParenthesizedExpression).expression;
        if ((KIND_FLAGS[callee.kind] ?? 0) & FLAG_FUNCTION_LIKE) (invokedAtOnce ??= new Set()).add(callee);

        const firstArg = call.arguments[0];
        if (firstArg) {
          const expr = call.expression;
          const isImport = expr.kind === IMPORT_KEYWORD;
          const isRequireCall = expr.kind === IDENTIFIER && (expr as ts.Identifier).text === "require";
          const isRequire = isRequireCall && shadowDepth === 0;
          const isMock = !isImport && !isRequireCall && isMockModuleCall(expr);
          const syntaxLiteral = firstArg.kind === STRING_LITERAL || firstArg.kind === NO_SUBSTITUTION_TEMPLATE_LITERAL;
          if (syntaxLiteral && (isImport || isRequireCall || isMock)) {
            prevSkip = skipLiteral;
            skipLiteral = firstArg;
            changedSkip = true;
          }
          if (isImport || isRequire) {
            if (syntaxLiteral) {
              refs.push({
                specifier: (firstArg as ts.StringLiteralLike).text,
                kind: isImport ? "dynamic-import" : "require",
                dynamic: isImport,
                computed: false,
              });
            } else {
              const folded = foldedSpecifier(specifierParts(firstArg, consts ??= singleConstBindings(sourceFile)));
              const literal = "literal" in folded;
              const patterns = "patterns" in folded ? folded.patterns : undefined;
              refs.push({
                specifier: literal ? folded.literal : firstArg.getText(sourceFile).slice(0, 200),
                kind: isImport ? "dynamic-import" : "require",
                dynamic: true,
                computed: !literal,
                ...(patterns ? { patterns } : {}),
                ...(!literal && functionDepth === 0 ? { atLoad: true } : {}),
                ...(!literal && !patterns && jsonPathExpression(firstArg, assignments ??= nameAssignments(sourceFile)) ? { jsonOnly: true } : {}),
                ...(!literal && !patterns && envOrBarePackage(firstArg, assignments ??= nameAssignments(sourceFile)) ? { bareDefault: true } : {}),
              });
            }
          } else if (isMock && syntaxLiteral) {
            refs.push({ specifier: (firstArg as ts.StringLiteralLike).text, kind: "import", dynamic: false, mock: true, ...(replacesModule(call, sourceFile) ? { mockReplaced: true } : {}) });
          } else if (syntaxLiteral && isResolveCall(expr, shadowDepth > 0)) {
            // The literal is still visited as a path, which is what links `require.resolve("./local.js")`.
            refs.push({ specifier: (firstArg as ts.StringLiteralLike).text, kind: "require", dynamic: false, resolveOnly: true });
          } else if (isImportMetaGlob(expr)) {
            // Vite expands these at build time; without them a file loaded only through a glob had no edge.
            const items = ts.isArrayLiteralExpression(firstArg) ? [...firstArg.elements] : [firstArg];
            const globs = items.map((item) => ts.isStringLiteral(item) || ts.isNoSubstitutionTemplateLiteral(item) ? item.text : undefined);
            const patterns = globs.every((glob) => glob !== undefined) ? globs.map((glob) => globPattern(glob!)) : [];
            refs.push({
              specifier: firstArg.getText(sourceFile).slice(0, 200),
              kind: "dynamic-import",
              dynamic: true,
              computed: true,
              ...(patterns.length && patterns.every(Boolean) ? { patterns: patterns as NonNullable<ImportRef["patterns"]> } : {}),
              ...(functionDepth === 0 ? { atLoad: true } : {}),
            });
          } else if (hasAstroLoaders && expr.kind === IDENTIFIER && astroLoaders.has((expr as ts.Identifier).text)) {
            const loader = astroLoaders.get((expr as ts.Identifier).text)!;
            const patterns = (loader === "file" ? astroContentFilePatterns : astroContentGlobPatterns)(firstArg, consts ??= singleConstBindings(sourceFile));
            refs.push({
              specifier: `astro/loaders ${loader}(${firstArg.getText(sourceFile).slice(0, 160)})`,
              kind: "dynamic-import",
              dynamic: true,
              computed: true,
              astroContentGlob: true,
              ...(patterns ? { patterns } : {}),
              ...(functionDepth === 0 ? { atLoad: true } : {}),
            });
          }
        }
      } else if (kind === IMPORT_DECLARATION) {
        const decl = node as ts.ImportDeclaration;
        const specifier = decl.moduleSpecifier;
        if (specifier.kind === STRING_LITERAL) {
          prevSkip = skipLiteral;
          skipLiteral = specifier;
          changedSkip = true;
          const clause = decl.importClause;
          const isTypeOnly = clause?.isTypeOnly ?? false;
          const edgeKind: DependencyEdgeKind = isTypeOnly ? "type-import" : "import";
          const inlineTypeOnly = !isTypeOnly && !!clause && !clause.name && !!clause.namedBindings
            && ts.isNamedImports(clause.namedBindings) && allInlineType(clause.namedBindings.elements);
          const bindings = clause && !(clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))
            ? [...(clause.name ? ["default"] : []), ...(clause.namedBindings && ts.isNamedImports(clause.namedBindings)
              ? clause.namedBindings.elements.filter((el) => !el.isTypeOnly).map((el) => (el.propertyName ?? el.name).text) : [])]
            : undefined;
          refs.push({ specifier: (specifier as ts.StringLiteral).text, kind: edgeKind, dynamic: false, ...(jsonImportAttribute(decl) ? { jsonAsset: true } : {}), ...(inlineTypeOnly ? { inlineTypeOnly } : {}), ...(bindings ? { names: bindings } : {}) });
        } else if (specifier.kind === NO_SUBSTITUTION_TEMPLATE_LITERAL) {
          prevSkip = skipLiteral;
          skipLiteral = specifier;
          changedSkip = true;
        }
      } else if (kind === EXPORT_DECLARATION) {
        const decl = node as ts.ExportDeclaration;
        const specifier = decl.moduleSpecifier;
        if (specifier) {
          if (specifier.kind === STRING_LITERAL) {
            prevSkip = skipLiteral;
            skipLiteral = specifier;
            changedSkip = true;
            const edgeKind: DependencyEdgeKind = decl.isTypeOnly ? "type-import" : "re-export";
            const inlineTypeOnly = !decl.isTypeOnly && !!decl.exportClause && ts.isNamedExports(decl.exportClause) && allInlineType(decl.exportClause.elements);
            const clause = decl.exportClause;
            const reexport = !clause ? { star: true }
              : ts.isNamespaceExport(clause) ? { namespace: clause.name.text }
              : { pairs: clause.elements.filter((el) => !el.isTypeOnly).map((el): [string, string] => [el.name.text, (el.propertyName ?? el.name).text]) };
            refs.push({ specifier: (specifier as ts.StringLiteral).text, kind: edgeKind, dynamic: false, ...(inlineTypeOnly ? { inlineTypeOnly } : {}), reexport });
          } else if (specifier.kind === NO_SUBSTITUTION_TEMPLATE_LITERAL) {
            prevSkip = skipLiteral;
            skipLiteral = specifier;
            changedSkip = true;
          }
        }
      } else if (kind === IMPORT_EQUALS_DECLARATION) {
        const decl = node as ts.ImportEqualsDeclaration;
        if (decl.moduleReference.kind === EXTERNAL_MODULE_REFERENCE) {
          const specifier = (decl.moduleReference as ts.ExternalModuleReference).expression;
          if (specifier && specifier.kind === STRING_LITERAL) {
            refs.push({ specifier: (specifier as ts.StringLiteral).text, kind: decl.isTypeOnly ? "type-import" : "require", dynamic: false });
          }
        }
      } else if (kind === EXTERNAL_MODULE_REFERENCE) {
        const expr = (node as ts.ExternalModuleReference).expression;
        if (expr && (expr.kind === STRING_LITERAL || expr.kind === NO_SUBSTITUTION_TEMPLATE_LITERAL)) {
          prevSkip = skipLiteral;
          skipLiteral = expr;
          changedSkip = true;
        }
      }
    }

    ts.forEachChild(node, visit);
    if (changedSkip) skipLiteral = prevSkip;
    if (body) functionDepth--;
    if (isType) typeDepth--;
    if (shadows) shadowDepth--;
  }

  visit(sourceFile);
  return { refs, referencedFiles: sourceFile.referencedFiles.length, locals: [...locals].sort(), opaque, pathLiterals: [...pathLiterals] };
}

/** Parses `text` as the Program would (no parent pointers, script kind from the file name) and extracts
 * its imports. */
export function parseImportRefs(fileName: string, text: string, parse: ParseOptions): ExtractedImports {
  return extractFromSourceFile(ts.createSourceFile(fileName, text, {
    languageVersion: parse.languageVersion,
    impliedNodeFormat: parse.impliedNodeFormat,
    jsDocParsingMode: parse.jsDocParsingMode,
  }));
}
