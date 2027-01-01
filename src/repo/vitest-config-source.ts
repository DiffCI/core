// SPDX-License-Identifier: MIT
// Writes out a Vitest config that is built rather than written as one object (#610): returned by a sibling
// module's function, as in Vercel AI's `export default createVitestConfig('node')`, or joined with Vite's
// `mergeConfig`, with the other half in a sibling or a workspace package (Strapi's `vitest-config/presets/unit`). The result is an equivalent config source for the static reader in test-discovery.ts.
// Nothing is executed, and any other shape gives undefined, which leaves the config unread.
import ts from "typescript";
import type { ConfigModuleReader } from "./test-discovery.js";

export interface ExpandedConfig {
  source: string;
  /** Files the config was read from, relative to its own directory. */
  files: string[];
}

interface Module {
  ast: ts.SourceFile;
  /** Undefined for the config itself. */
  file?: string;
}

/** An object literal and the module whose names it uses. */
interface Located { object: ts.ObjectLiteralExpression; module: Module }

/** Vite joins these as lists, whichever side is a list. */
const LISTS = new Set(["include", "exclude", "plugins", "projects", "setupFiles", "globalSetup", "includeSource"]);
/** Options that decide which files are tests, or whether a subset of them runs alike. */
const DECIDING = new Set([...LISTS, "test", "root", "dir", "typecheck", "workspace", "isolate", "extends", "name", "enabled", "only"]);
const MAX_DEPTH = 6;

function unwrap(value: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value)) value = value.expression;
  return value;
}

const isExported = (statement: ts.Statement): boolean =>
  Boolean(ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));

function defaultExport(ast: ts.SourceFile): ts.Expression | undefined {
  const found = ast.statements.filter((statement): statement is ts.ExportAssignment => ts.isExportAssignment(statement) && !statement.isExportEquals);
  return found.length === 1 ? found[0]!.expression : undefined;
}

/**
 * Whether the file is an ES module with no default export, which Vitest refuses as a config ("config must
 * export or return an object"). Vercel AI's `vitest.config.js` only exports the function its real configs call.
 */
export function exportsNoConfig(source: string): boolean {
  const ast = ts.createSourceFile("config.ts", source, ts.ScriptTarget.Latest, true);
  let named = false;
  for (const statement of ast.statements) {
    if (ts.isExportAssignment(statement)) return false;
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) return false;
      if (statement.exportClause.elements.some((element) => element.name.text === "default")) return false;
      named = true;
    } else if (isExported(statement) && !ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement)) {
      if (ts.getModifiers(statement as ts.HasModifiers)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) return false;
      named = true;
    }
  }
  return named && !/\b(?:module|exports)\b/.test(source);
}

/** Every name a statement declares at the top level of its module. */
function declaredNames(statement: ts.Statement): string[] {
  const names: string[] = [];
  const binding = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) names.push(name.text);
    else for (const element of name.elements) if (ts.isBindingElement(element)) binding(element.name);
  };
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (clause?.name) names.push(clause.name.text);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) names.push(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) names.push(...bindings.elements.map((element) => element.name.text));
  } else if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) binding(declaration.name);
  } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) names.push(statement.name.text);
  return names;
}

export function expandVitestConfig(source: string, readModule: ConfigModuleReader | undefined): ExpandedConfig | undefined {
  const main: Module = { ast: ts.createSourceFile("config.ts", source, ts.ScriptTarget.Latest, true) };
  const modules = new Map<string, Module>();
  /** Parameters of the functions called, which become constants. */
  const parameters = new Map<string, string>();
  /** Statements whose content was taken into the result, so they are not repeated in it. */
  const used = new Set<ts.Statement>();
  let changed = false;

  const imported = (module: Module, name: string): { specifier: string; export: string } | undefined => {
    for (const statement of module.ast.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.importClause || statement.importClause.isTypeOnly) continue;
      const specifier = statement.moduleSpecifier.text;
      if (statement.importClause.name?.text === name) return { specifier, export: "default" };
      const bindings = statement.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) {
        if (element.name.text === name && !element.isTypeOnly) return { specifier, export: (element.propertyName ?? element.name).text };
      }
    }
    return undefined;
  };
  const isVite = (module: Module, name: string, exported: string): boolean => {
    const found = imported(module, name);
    return found !== undefined && found.export === exported && (found.specifier === "vitest/config" || found.specifier === "vite");
  };
  /** The reader resolves `./` from the config's directory, so it cannot follow a package's own relative imports. */
  const packageModule = (module: Module): boolean => Boolean(module.file?.includes("/"));
  const open = (specifier: string, from: Module): Module | undefined => {
    if (specifier.startsWith(".") && (!specifier.startsWith("./") || packageModule(from))) return;
    const read = readModule?.(specifier);
    if (!read?.file) return;
    // A package's own directory is not the config's, which is what these would be taken for.
    if (read.file.includes("/") && /__dirname|__filename|import\.meta|process\.cwd/.test(read.source)) return;
    const known = modules.get(read.file);
    if (known) return known;
    const module = { ast: ts.createSourceFile("sibling.ts", read.source, ts.ScriptTarget.Latest, true), file: read.file };
    modules.set(read.file, module);
    return module;
  };
  /** References besides the declaration: a binding used anywhere else could be changed there. */
  const references = (ast: ts.SourceFile, name: string): number => {
    let count = 0;
    const visit = (node: ts.Node): void => { if (ts.isIdentifier(node) && node.text === name) count += 1; ts.forEachChild(node, visit); };
    visit(ast);
    return count;
  };
  /** What `name` is in `module`: a top-level constant's value or a function, followed through one import. */
  const definition = (module: Module, name: string, depth: number): { value: ts.Expression | ts.FunctionDeclaration; module: Module } | undefined => {
    if (depth > MAX_DEPTH) return;
    const from = imported(module, name);
    if (from) {
      const target = open(from.specifier, module);
      if (!target) return;
      if (from.export === "default") {
        const value = defaultExport(target.ast);
        return value && references(module.ast, name) <= 2 ? { value, module: target } : undefined;
      }
      const declared = target.ast.statements.filter((statement) => isExported(statement) && declaredNames(statement).includes(from.export));
      const found = declared.length === 1 ? definition(target, from.export, depth + 1) : undefined;
      const callable = found && (ts.isFunctionDeclaration(found.value) || ts.isArrowFunction(found.value) || ts.isFunctionExpression(found.value));
      // An object used anywhere but here could be changed there (`base.test.include = [...]`).
      return callable || references(module.ast, name) <= 2 ? found : undefined;
    }
    const statements = module.ast.statements.filter((statement) => declaredNames(statement).includes(name));
    const statement = statements[0];
    if (statements.length !== 1 || !statement) return;
    if (ts.isFunctionDeclaration(statement)) { used.add(statement); return { value: statement, module }; }
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const) || statement.declarationList.declarations.length !== 1) return;
    const value = statement.declarationList.declarations[0]!.initializer;
    if (!value) return;
    const bare = unwrap(value);
    const callable = ts.isArrowFunction(bare) || ts.isFunctionExpression(bare);
    // Once where it is declared and, unless it is only reached through an import, once where it is used.
    if (!callable && references(module.ast, name) > (isExported(statement) ? 1 : 2)) return;
    used.add(statement);
    return { value: bare, module };
  };
  const literal = (value: ts.Expression): string | undefined => {
    const bare = unwrap(value);
    return ts.isStringLiteral(bare) || ts.isNoSubstitutionTemplateLiteral(bare) ? JSON.stringify(bare.text)
      : ts.isNumericLiteral(bare) || bare.kind === ts.SyntaxKind.TrueKeyword || bare.kind === ts.SyntaxKind.FalseKeyword ? bare.getText() : undefined;
  };

  /** The text of the object an expression gives, or the object itself when nothing had to be joined. */
  const resolve = (expression: ts.Expression, module: Module, depth: number): Located | string | undefined => {
    if (depth > MAX_DEPTH) return;
    const value = unwrap(expression);
    if (ts.isObjectLiteralExpression(value)) return { object: value, module };
    if (ts.isIdentifier(value)) {
      const found = definition(module, value.text, depth);
      if (!found || ts.isFunctionDeclaration(found.value)) return;
      changed = true;
      return resolve(found.value, found.module, depth + 1);
    }
    if (!ts.isCallExpression(value) || !ts.isIdentifier(value.expression)) return;
    const callee = value.expression.text;
    if (isVite(module, callee, "defineConfig") || isVite(module, callee, "defineProject")) return value.arguments.length === 1 ? resolve(value.arguments[0]!, module, depth + 1) : undefined;
    if (isVite(module, callee, "mergeConfig")) {
      if (value.arguments.length !== 2) return;
      const sides = value.arguments.map((argument) => resolve(argument, module, depth + 1));
      if (!sides[0] || !sides[1]) return;
      changed = true;
      return merge(sides[0], sides[1]);
    }
    const found = definition(module, callee, depth);
    const fn = found?.value;
    if (!found || !fn || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !fn.body || fn.asteriskToken
      || ts.getModifiers(fn)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) || fn.parameters.length !== value.arguments.length) return;
    for (const [index, parameter] of fn.parameters.entries()) {
      const argument = literal(value.arguments[index]!);
      if (argument === undefined || !ts.isIdentifier(parameter.name) || parameter.dotDotDotToken) return;
      const before = parameters.get(parameter.name.text);
      // Two calls that give one name different values cannot share a constant.
      if (before !== undefined && before !== argument) return;
      parameters.set(parameter.name.text, argument);
    }
    let body: ts.Expression | undefined;
    if (ts.isBlock(fn.body)) {
      const only = fn.body.statements.length === 1 ? fn.body.statements[0]! : undefined;
      body = only && ts.isReturnStatement(only) ? only.expression : undefined;
    } else body = fn.body;
    if (!body) return;
    changed = true;
    return resolve(body, found.module, depth + 1);
  };

  const text = (side: Located | string): string => typeof side === "string" ? side : side.object.getText(side.module.ast);
  /** Options by name, as source; undefined when a spread, method or computed key hides some. */
  const options = (side: string): Map<string, string> | undefined => {
    const statement = ts.createSourceFile("object.ts", `(${side});`, ts.ScriptTarget.Latest, true).statements[0];
    const object = statement && ts.isExpressionStatement(statement) ? unwrap(statement.expression) : undefined;
    if (!object || !ts.isObjectLiteralExpression(object)) return;
    const values = new Map<string, string>();
    for (const property of object.properties) {
      const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : undefined;
      const value = ts.isPropertyAssignment(property) ? property.initializer.getText() : ts.isShorthandPropertyAssignment(property) ? property.name.text : undefined;
      if (name === undefined || value === undefined || values.has(name)) return;
      values.set(name, value);
    }
    return values;
  };
  /** Vite's mergeConfig: objects join key by key, lists are appended, and otherwise the second value wins. */
  const merge = (first: Located | string, second: Located | string): string | undefined => {
    const left = options(text(first));
    const right = options(text(second));
    if (!left || !right) return;
    for (const [name, value] of right) {
      const before = left.get(name);
      if (before === undefined) { left.set(name, value); continue; }
      if (LISTS.has(name)) { left.set(name, `[...(${before}), ...(${value})]`); continue; }
      const both = options(before) && options(value) ? merge(before, value) : undefined;
      if (both !== undefined) left.set(name, both);
      // `undefined` and `null` leave the first value in place, and a name could hold either.
      else if (DECIDING.has(name) && !/^(?:true|false|"[^"]*"|'[^']*')$/.test(value)) return;
      else left.set(name, value);
    }
    return `{ ${[...left].map(([name, value]) => `${/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)}: ${value}`).join(", ")} }`;
  };

  const exported = defaultExport(main.ast);
  const result = exported && resolve(exported, main, 0);
  if (!result || !changed) return;

  // All the modules' other statements share one scope now, so no name may mean two things.
  const meanings = new Map<string, string>();
  const statements = new Set<string>();
  const siblings = new Set([...modules.values()].map(({ file }) => file!));
  for (const module of [main, ...modules.values()]) {
    for (const statement of module.ast.statements) {
      if (ts.isExportAssignment(statement) || used.has(statement)) continue;
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const specifier = statement.moduleSpecifier.text;
        // Whatever a package's module imports from beside it is not read, and could change what it exports.
        if (specifier.startsWith(".") && packageModule(module)) return;
        const read = !specifier.startsWith(".") || specifier.startsWith("./") ? readModule?.(specifier) : undefined;
        if (read?.file && siblings.has(read.file)) continue;
        for (const name of declaredNames(statement)) {
          const from = imported(module, name);
          const meaning = `${specifier}#${from?.export ?? "*"}`;
          if (meanings.has(name) && meanings.get(name) !== meaning) return;
          meanings.set(name, meaning);
        }
      } else for (const name of declaredNames(statement)) {
        if (meanings.has(name)) return;
        meanings.set(name, `${module.file ?? ""}:${name}`);
      }
      statements.add(statement.getText(module.ast));
    }
  }
  for (const [name, value] of parameters) {
    if (meanings.has(name)) return;
    statements.add(`const ${name} = ${value};`);
  }
  return { source: `${[...statements].join("\n")}\nexport default ${text(result)};\n`, files: [...siblings].sort() };
}
