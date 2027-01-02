// SPDX-License-Identifier: MIT
import { posix } from "node:path";
import ts from "typescript";
import type { ModuleBindings } from "./types.js";

/**
 * Which tests can run a computed `import(x)` or `require(x)` that sits inside a function (#617).
 *
 * Loading a module does not run its functions, so such a load happens only in a test that calls the function.
 * Strapi's `importDefault` is one of about 60 exports of a package nearly everything imports, and every change
 * selected 1,626 tests because of it. The function is followed by name: a top-level function, class or plain
 * object that mentions it can call it, so that declaration is followed in turn, through imports and re-exports,
 * up to the tests. Code that could call it while its module loads (a top-level statement or call that mentions
 * it) counts for every test that loads that module.
 *
 * A value derived from the function can only come from code that mentions the function, and that code is itself
 * followed. What cannot be read or named counts as calling it. `undefined` means the walk does not apply.
 */
export interface CallReachContext {
  bindings: Readonly<Record<string, ModuleBindings>>;
  /** Files with a runtime edge to the given one. */
  importersOf: (path: string) => readonly string[];
  /** Kinds of the edges between two files. */
  edgeKinds: (from: string, to: string) => ReadonlySet<string>;
  read: (path: string) => string | undefined;
  /** Files the given one has a runtime edge to. */
  importsOf: (path: string) => readonly string[];
  /** The specifier names a package from outside the repository, or a Node module. */
  isExternal: (importer: string, specifier: string) => boolean;
  isTest: (path: string) => boolean;
}

/** Names another file can use to reach the load; "*" when they cannot be listed. */
type Names = Set<string> | "*";

const SCRIPT = /\.[cm]?[jt]sx?$/;
const FOLLOWED_KINDS = new Set(["import", "re-export", "dynamic-import", "require", "type-import"]);

const skipParentheses = (node: ts.Node): ts.Node => {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) current = current.expression;
  return current;
};

/** `require(x)`, `import(x)`, `import.meta.glob(x)`, `jest.requireActual(x)` and the like. */
function isModuleCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  return callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")
    || (ts.isPropertyAccessExpression(callee) && (ts.isMetaProperty(callee.expression) || /^(?:import|require)/.test(callee.name.text)));
}

function parse(path: string, read: CallReachContext["read"]): ts.SourceFile | undefined {
  if (!SCRIPT.test(path)) return undefined;
  const text = read(path);
  if (text === undefined) return undefined;
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  return (file as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length ? undefined : file;
}

const withoutExtension = (path: string): string => path.replace(SCRIPT, "");

/** Whether `specifier` in `importer` is known to name another file than `target`. */
function namesAnother(importer: string, specifier: ts.Node | undefined, target: string, context: CallReachContext): boolean {
  if (!specifier || !ts.isStringLiteralLike(specifier)) return false;
  if (!/^\.\.?(?:\/|$)/.test(specifier.text)) return context.isExternal(importer, specifier.text);
  const path = posix.join(posix.dirname(importer), specifier.text).replace(/\/$/, "");
  const named = context.importsOf(importer).filter((file) => file === path || withoutExtension(file) === withoutExtension(path)
    || withoutExtension(file) === path || withoutExtension(file) === `${path}/index`);
  return named.length > 0 && !named.includes(target);
}

const boundNames = (name: ts.BindingName): string[] => ts.isIdentifier(name) ? [name.text]
  : name.elements.flatMap((element) => ts.isOmittedExpression(element) ? [] : boundNames(element.name));

/** An identifier that names a member or a key, not a binding in scope. */
function namesMember(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  if (ts.isBindingElement(parent)) return parent.propertyName === node;
  return (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)
    || ts.isGetAccessor(parent) || ts.isSetAccessor(parent) || ts.isJsxAttribute(parent)) && parent.name === node;
}

/**
 * The names `file` exports that can reach a source, or `atLoad` when loading the file can already do so.
 * `sources` are the tainted local names; `isSource` marks further nodes that count, the loads themselves.
 * `modules` are namespace imports and calls that hand over a module, of which only `members` lead to the load.
 */
function followInFile(
  file: ts.SourceFile,
  sources: ReadonlySet<string>,
  isSource: (node: ts.Node) => boolean,
  modules: { names: ReadonlySet<string>; calls: ReadonlySet<ts.Node>; members: Names } = { names: new Set(), calls: new Set(), members: new Set() },
): { atLoad: boolean; exported: Names } {
  const tainted = new Set(sources);
  let atLoad = false;
  let exportsAll = false;
  let defaultTainted = false;

  const leads = (member: string): boolean => modules.members === "*" || modules.members.has(member);
  /** A whole module: a namespace import, or `require("x")` / `await import("x")`. */
  const isModule = (node: ts.Node): boolean => {
    let value = skipParentheses(node);
    while (ts.isAwaitExpression(value)) value = skipParentheses(value.expression);
    return ts.isIdentifier(value) ? modules.names.has(value.text) && !tainted.has(value.text) && !namesMember(value)
      : modules.calls.has(value) && !(value as ts.CallExpression).arguments.some((argument) => mentions(argument));
  };
  /** `{ a, b: c }` names the members it takes; a rest element, a default or a computed name does not. */
  const takenMembers = (pattern: ts.ObjectBindingPattern): { member: string; names: string[] }[] | undefined => {
    const taken: { member: string; names: string[] }[] = [];
    for (const element of pattern.elements) {
      const key = element.propertyName ?? element.name;
      if (element.dotDotDotToken || !ts.isIdentifier(key) && !ts.isStringLiteral(key) || mentions(element.initializer)) return undefined;
      taken.push({ member: key.text, names: boundNames(element.name) });
    }
    return taken;
  };

  const mentions = (node: ts.Node | undefined): boolean => {
    if (!node) return false;
    if (isSource(node)) return true;
    // Reading another member of a module runs nothing and leads nowhere.
    if (ts.isPropertyAccessExpression(node) && isModule(node.expression)) return leads(node.name.text);
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name) && isModule(node.initializer)) {
      const taken = takenMembers(node.name);
      if (taken) return taken.some(({ member }) => leads(member));
    }
    if (isModule(node)) return true;
    if (ts.isIdentifier(node)) return tainted.has(node.text) && !namesMember(node);
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return false;
    return ts.forEachChild(node, (child) => mentions(child) || undefined) ?? false;
  };

  /** How evaluating an expression once treats the sources in it: not at all, only held, or possibly called. */
  const evaluate = (expression: ts.Node | undefined): "none" | "held" | "called" => {
    if (!expression || !mentions(expression)) return "none";
    const node = skipParentheses(expression);
    if (ts.isIdentifier(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || isModule(node)
      || ts.isPropertyAccessExpression(node) && isModule(node.expression)) return "held";
    if (ts.isClassExpression(node)) return classRunsSource(node) ? "called" : "held";
    const all = (parts: readonly (ts.Node | undefined)[]) => parts.some((part) => evaluate(part) === "called") ? "called" as const : "held" as const;
    if (ts.isObjectLiteralExpression(node)) {
      if (node.properties.some((property) => property.name && ts.isComputedPropertyName(property.name) && mentions(property.name))) return "called";
      return all(node.properties.map((property) => {
        if (ts.isPropertyAssignment(property)) return property.initializer;
        if (ts.isSpreadAssignment(property)) return mentions(property) ? property : undefined;
        return undefined;
      }));
    }
    if (ts.isArrayLiteralExpression(node)) return all(node.elements);
    if (ts.isConditionalExpression(node)) return all([node.condition, node.whenTrue, node.whenFalse]);
    return "called";
  };

  /** A class whose own evaluation (statics, decorators, computed names, its base expression) mentions a source. */
  function classRunsSource(node: ts.ClassLikeDeclaration): boolean {
    const decorated = (target: ts.Node) => ts.canHaveDecorators(target) && (ts.getDecorators(target) ?? []).some(mentions);
    if (decorated(node)) return true;
    for (const clause of node.heritageClauses ?? []) {
      if (clause.token === ts.SyntaxKind.ExtendsKeyword && clause.types.some((type) => mentions(type.expression) && !ts.isIdentifier(type.expression))) return true;
    }
    return node.members.some((member) => {
      if (decorated(member) || (ts.isConstructorDeclaration(member) || ts.isMethodDeclaration(member)) && member.parameters.some(decorated)) return true;
      if (member.name && ts.isComputedPropertyName(member.name) && mentions(member.name)) return true;
      if (ts.isClassStaticBlockDeclaration(member)) return mentions(member);
      return ts.isPropertyDeclaration(member) && !!member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
        && evaluate(member.initializer) === "called";
    });
  }

  const taint = (names: readonly string[]): boolean => {
    let grew = false;
    for (const name of names) if (!tainted.has(name)) { tainted.add(name); grew = true; }
    return grew;
  };

  for (let changed = true; changed && !atLoad;) {
    changed = false;
    for (const statement of file.statements) {
      if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) continue;
      if (ts.isFunctionDeclaration(statement)) {
        if (![...statement.parameters, statement.body].some(mentions)) continue;
        if (statement.name) changed = taint([statement.name.text]) || changed;
        if (statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) defaultTainted = true;
        continue;
      }
      if (ts.isClassDeclaration(statement)) {
        if (![...(statement.modifiers ?? []), ...(statement.heritageClauses ?? []).filter((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword), ...statement.members].some(mentions)) continue;
        if (classRunsSource(statement)) { atLoad = true; break; }
        if (statement.name) changed = taint([statement.name.text]) || changed;
        if (statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) defaultTainted = true;
        continue;
      }
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (!mentions(declaration)) continue;
          // `const utils = require("./utils")` names the module, as `import * as utils` does.
          if (ts.isIdentifier(declaration.name) && modules.names.has(declaration.name.text) && declaration.initializer && isModule(declaration.initializer)) continue;
          if (declaration.initializer && ts.isObjectBindingPattern(declaration.name) && isModule(declaration.initializer)) {
            const taken = takenMembers(declaration.name);
            if (!taken) { atLoad = true; break; }
            changed = taint(taken.filter(({ member }) => leads(member)).flatMap(({ names }) => names)) || changed;
            continue;
          }
          const held = evaluate(declaration.initializer);
          // Destructuring a value this file built can run a getter.
          if (held === "called" || !ts.isIdentifier(declaration.name)) { atLoad = true; break; }
          if (held === "held") changed = taint(boundNames(declaration.name)) || changed;
        }
        if (atLoad) break;
        continue;
      }
      if (ts.isExportAssignment(statement)) {
        const held = evaluate(statement.expression);
        if (held === "called") { atLoad = true; break; }
        if (held === "held") { if (statement.isExportEquals) exportsAll = true; else defaultTainted = true; }
        continue;
      }
      if (!mentions(statement)) continue;
      // `module.exports = { load }` and `exports.load = load` hold the value; any other statement may call it.
      const assignment = ts.isExpressionStatement(statement) ? skipParentheses(statement.expression) : undefined;
      if (assignment && ts.isBinaryExpression(assignment) && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && /^(?:module\s*\.\s*)?exports\b/.test(assignment.left.getText(file)) && !mentions(assignment.left) && evaluate(assignment.right) === "held") {
        exportsAll = true;
        continue;
      }
      atLoad = true;
      break;
    }
  }
  if (atLoad) return { atLoad, exported: "*" };
  if (exportsAll) return { atLoad, exported: "*" };

  const exported = new Set<string>(defaultTainted ? ["default"] : []);
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        const local = (element.propertyName ?? element.name).text;
        if (tainted.has(local) || modules.names.has(local)) exported.add(element.name.text);
      }
    } else if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      const names = ts.isVariableStatement(statement) ? statement.declarationList.declarations.flatMap((declaration) => boundNames(declaration.name))
        : (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name ? [statement.name.text] : [];
      for (const name of names) if (tainted.has(name) || modules.names.has(name)) exported.add(name);
    }
  }
  return { atLoad, exported };
}

/** Whether `file` is known to export `name`; an importer may otherwise receive the whole module under it. */
function exportsName(file: string, name: string, bindings: CallReachContext["bindings"], visiting = new Set<string>()): boolean {
  const own = bindings[file];
  if (visiting.has(file) || !own || own.opaque) return false;
  visiting.add(file);
  if (own.locals.includes(name)) return true;
  return Object.entries(own.reexports).some(([target, forwarded]) => forwarded.namespaces.includes(name)
    || forwarded.pairs.some(([exportedName]) => exportedName === name)
    || (forwarded.star && name !== "default" && exportsName(target, name, bindings, visiting)));
}

/**
 * The files whose loading can run the computed loads of `loader`: test files that name a function leading to
 * them, and modules that call one while loading. A test can run the load only if it is, or loads, one of these.
 */
export function callReach(loader: string, specifiers: readonly string[], context: CallReachContext): Set<string> | undefined {
  const file = parse(loader, context.read);
  if (!file || !context.bindings[loader]) return undefined;
  // Every load of the file counts, and each recorded one must be among them.
  const loads = new Set<ts.Node>();
  const texts = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (isModuleCall(node) && node.arguments[0] && !ts.isStringLiteralLike(node.arguments[0])) {
      loads.add(node);
      texts.add(node.arguments[0].getText(file).slice(0, 200));
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  if (!specifiers.length || !specifiers.every((specifier) => texts.has(specifier))) return undefined;

  const running = new Set<string>();
  const reaching = new Map<string, Names>();
  const queue: string[] = [];
  /** Adds names of `path` that lead to the load, and revisits its importers when there are new ones. */
  const reach = (path: string, names: Names): void => {
    const known = reaching.get(path);
    if (known === "*") return;
    if (names === "*") { reaching.set(path, "*"); queue.push(path); return; }
    const added = [...names].filter((name) => !known?.has(name));
    if (!added.length) return;
    reaching.set(path, new Set([...(known ?? []), ...added]));
    queue.push(path);
  };
  const settle = (path: string, result: { atLoad: boolean; exported: Names }): void => {
    if (result.atLoad) running.add(path);
    else reach(path, result.exported);
  };

  const start = followInFile(file, new Set(), (node) => loads.has(node));
  // A load no export leads to is called in a way this does not see.
  if (!start.atLoad && start.exported !== "*" && !start.exported.size) return undefined;
  settle(loader, start);

  /** What each importer has been given so far: names that lead to the load, whether it takes a whole module that
   * has one, and whether any name of that module may. */
  const given = new Map<string, { names: Set<string>; whole: boolean; every: boolean }>();
  while (queue.length) {
    const target = queue.pop()!;
    const names = reaching.get(target)!;
    for (const importer of context.importersOf(target)) {
      if (running.has(importer) || importer === target) continue;
      const own = context.bindings[importer];
      const forwarded = own?.reexports[target];
      const imported = own?.imports[target];
      if (own && forwarded === undefined && imported === undefined && own.typeImports?.includes(target)) continue;
      // Edges from a path string, a template or another language say nothing about what is called.
      if (!own || (forwarded === undefined && imported === undefined) || ![...context.edgeKinds(importer, target)].every((kind) => FOLLOWED_KINDS.has(kind))) { running.add(importer); continue; }
      if (forwarded) {
        const passed = new Set(forwarded.pairs.filter(([, name]) => names === "*" || names.has(name) || !exportsName(target, name, context.bindings)).map(([name]) => name));
        for (const namespace of forwarded.namespaces) passed.add(namespace);
        if (forwarded.star && names === "*") reach(importer, "*");
        else {
          if (forwarded.star) for (const name of names as Set<string>) if (name !== "default") passed.add(name);
          reach(importer, passed);
        }
      }
      if (imported === undefined) continue;
      const used = imported === "*" ? (names === "*" ? [] : [...names]) : imported.filter((name) => names === "*" || names.has(name) || !exportsName(target, name, context.bindings));
      if (imported !== "*" && !used.length) continue;
      if (context.isTest(importer)) { running.add(importer); continue; }
      const state = given.get(importer) ?? { names: new Set<string>(), whole: false, every: false };
      const before = `${state.names.size} ${state.whole} ${state.every}`;
      for (const name of used) state.names.add(name);
      if (imported === "*") {
        state.whole = true;
        state.every ||= names === "*";
        // Loading CommonJS output as an ES module puts the whole module under `default`.
        if (!exportsName(target, "default", context.bindings)) state.names.add("default");
      }
      given.set(importer, state);
      if (before === `${state.names.size} ${state.whole} ${state.every}`) continue;

      const source = parse(importer, context.read);
      if (!source) { running.add(importer); continue; }
      const locals = new Set<string>();
      const namespaces = new Set<string>();
      let explained = imported !== "*";
      for (const statement of source.statements) {
        if (ts.isImportEqualsDeclaration(statement)) {
          if (ts.isExternalModuleReference(statement.moduleReference) && namesAnother(importer, statement.moduleReference.expression, target, context)) continue;
          if (state.whole) { namespaces.add(statement.name.text); explained = true; }
          continue;
        }
        if (state.whole && ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
          for (const { name, initializer } of statement.declarationList.declarations) {
            const value = initializer && skipParentheses(initializer);
            if (ts.isIdentifier(name) && value && isModuleCall(value) && ts.isStringLiteralLike(value.arguments[0] ?? value) && !namesAnother(importer, value.arguments[0], target, context)) namespaces.add(name.text);
          }
        }
        if (!ts.isImportDeclaration(statement) || namesAnother(importer, statement.moduleSpecifier, target, context)) continue;
        const clause = statement.importClause;
        // `import "./x"` binds nothing, so it calls nothing by name.
        if (!clause) { explained = true; continue; }
        if (clause.isTypeOnly) continue;
        if (clause.name && (state.names.has("default") || state.every)) locals.add(clause.name.text);
        if (!clause.namedBindings) continue;
        if (ts.isNamespaceImport(clause.namedBindings)) { if (state.whole) { namespaces.add(clause.namedBindings.name.text); explained = true; } continue; }
        for (const element of clause.namedBindings.elements) {
          if (!element.isTypeOnly && (state.names.has((element.propertyName ?? element.name).text) || state.every)) locals.add(element.name.text);
        }
      }
      const modules = new Set<ts.Node>();
      if (state.whole) {
        const find = (node: ts.Node): void => { if (isModuleCall(node) && !namesAnother(importer, node.arguments[0], target, context)) { modules.add(node); explained = true; } ts.forEachChild(node, find); };
        find(source);
      }
      // An edge nothing in the file accounts for was added by a framework or plugin rule.
      if (!explained) { running.add(importer); continue; }
      settle(importer, followInFile(source, locals, () => false, { names: namespaces, calls: modules, members: state.every ? "*" : state.names }));
    }
  }
  return running;
}
