// SPDX-License-Identifier: MIT
/**
 * Test files named by `playwright*.config.*` (#496).
 *
 * Playwright's default `testMatch` is `*.spec|test.*`, but a repository can name its specs anything:
 * Sentry's browser-integration-tests runs `playwright test -c playwright.browser.config.ts` with
 * `testDir: './suites'` and `testMatch: /test.ts/`, so 583 `test.ts` files matched no default glob and
 * the package was a test-universe blind spot.
 *
 * The read is static (a config is repository code, never executed) and all or nothing: a config is read
 * only when every key that decides discovery (`testDir`, `testMatch`, `projects`) is a literal, or a spread
 * of the default export of a relative module that is itself readable. A config DiffCI cannot read adds
 * nothing, so the package keeps its fallback. A file that is wrongly included only costs compute, so a
 * regular expression is turned into a glob that matches at least what the expression does.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import ts from "typescript";

const CONFIG_FILE = /^playwright(?:\.[\w-]+)*\.config\.(?:[cm]?[jt]s)$/;
const MODULE_EXTENSIONS = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const DEFAULT_MATCH = "**/*.@(spec|test).?(c|m)[jt]s?(x)";

interface Discovery {
  testDir?: string;
  matches?: string[];
  projects?: Discovery[];
}

const UNREADABLE = Symbol("unreadable");

/** A regular expression's source as a glob that matches at least what it matches, or undefined. */
function regexGlob(source: string, flags: string): string | undefined {
  if (flags.replace(/[gmsuy]/g, "") !== "" || source.startsWith("^")) return undefined;
  let body = source;
  const anchoredEnd = body.endsWith("$") && !body.endsWith("\\$");
  if (anchoredEnd) body = body.slice(0, -1);
  let glob = "";
  for (let index = 0; index < body.length; index++) {
    const char = body[index]!;
    if (char === "\\") {
      const next = body[++index];
      if (next === undefined || !/[./\\-]/.test(next)) return undefined;
      glob += next === "/" ? "/" : next;
    } else if (char === ".") {
      if (body[index + 1] === "*") { glob += "*"; index++; } else glob += "?";
    } else if (/[\w-]/.test(char)) glob += char;
    else return undefined;
  }
  if (glob.length === 0 || glob.includes("/")) return undefined;
  return `*${glob}${anchoredEnd ? "" : "*"}`;
}

export function playwrightTestPatterns(repoPath: string): string[] {
  let names: string[] = [];
  try { names = readdirSync(repoPath).filter((name) => CONFIG_FILE.test(name)).sort(); } catch { return []; }
  const patterns: string[] = [];
  for (const name of names) {
    const found = readConfig(repoPath, name, 0);
    if (found === UNREADABLE) return [];
    patterns.push(...expand(found));
  }
  return [...new Set(patterns)];
}

function expand(config: Discovery): string[] {
  const entries = config.projects?.length ? config.projects.map((project) => ({ testDir: project.testDir ?? config.testDir, matches: project.matches ?? config.matches })) : [config];
  return entries.flatMap((entry) => {
    const directory = posix.normalize(entry.testDir ?? ".").replace(/^\.\/?/, "").replace(/\/$/, "");
    return (entry.matches ?? [DEFAULT_MATCH]).map((match) => {
      const cleaned = match.replace(/^(?:\.\/)+/, "");
      const relative = cleaned.includes("/") ? cleaned : `**/${cleaned}`;
      return directory ? `${directory}/${relative}` : relative;
    });
  });
}

function readConfig(repoPath: string, file: string, depth: number): Discovery | typeof UNREADABLE {
  if (depth > 3) return UNREADABLE;
  let source: string;
  try { source = readFileSync(join(repoPath, file), "utf8"); } catch { return UNREADABLE; }
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const variables = new Map<string, ts.Expression>();
  const imports = new Map<string, string>();
  let exported: ts.Expression | undefined;
  for (const statement of ast.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.initializer) variables.set(declaration.name.text, declaration.initializer);
    } else if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause?.name) {
      imports.set(statement.importClause.name.text, statement.moduleSpecifier.text);
    } else if (ts.isExportAssignment(statement)) exported = statement.expression;
  }
  if (!exported) return UNREADABLE;
  const unwrap = (expression: ts.Expression): ts.Expression => {
    let current = expression;
    for (;;) {
      if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) current = current.expression;
      else if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && current.expression.text === "defineConfig" && current.arguments.length === 1) current = current.arguments[0]!;
      else if (ts.isIdentifier(current) && variables.has(current.text)) current = variables.get(current.text)!;
      else return current;
    }
  };
  const string = (expression: ts.Expression): string | undefined => ts.isStringLiteralLike(expression) ? expression.text : undefined;
  const matchOf = (expression: ts.Expression): string | undefined => {
    if (ts.isRegularExpressionLiteral(expression)) {
      const closing = expression.text.lastIndexOf("/");
      return regexGlob(expression.text.slice(1, closing), expression.text.slice(closing + 1));
    }
    return string(expression);
  };
  const matches = (expression: ts.Expression): string[] | undefined => {
    const values = ts.isArrayLiteralExpression(expression) ? expression.elements.map((element) => matchOf(element)) : [matchOf(expression)];
    return values.every((value): value is string => value !== undefined) ? values : undefined;
  };
  const read = (expression: ts.Expression, depthLeft: number): Discovery | typeof UNREADABLE => {
    const object = unwrap(expression);
    if (!ts.isObjectLiteralExpression(object) || depthLeft < 0) return UNREADABLE;
    let result: Discovery = {};
    for (const property of object.properties) {
      if (ts.isSpreadAssignment(property)) {
        const target = unwrap(property.expression);
        const specifier = ts.isIdentifier(property.expression) ? imports.get(property.expression.text) : undefined;
        if (specifier && specifier.startsWith(".")) {
          const base = posix.join(dirname(file).replace(/\\/g, "/"), specifier);
          const candidate = [base, ...MODULE_EXTENSIONS.map((extension) => base + extension)].find((path) => path !== "." && existsSync(join(repoPath, path)) && CONFIG_FILE.test(posix.basename(path)));
          const inherited = candidate ? readConfig(repoPath, candidate, depth + 1) : UNREADABLE;
          if (inherited === UNREADABLE) return UNREADABLE;
          result = { ...result, ...inherited };
        } else {
          const nested = read(target, depthLeft - 1);
          if (nested === UNREADABLE) return UNREADABLE;
          result = { ...result, ...nested };
        }
        continue;
      }
      if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))) {
        if (ts.isShorthandPropertyAssignment(property) && /^(?:testDir|testMatch|projects)$/.test(property.name.text)) return UNREADABLE;
        if (ts.isMethodDeclaration(property) || ts.isGetAccessor(property)) continue;
        continue;
      }
      const key = property.name.text;
      if (key === "testDir") {
        const value = string(unwrap(property.initializer));
        if (value === undefined) return UNREADABLE;
        result.testDir = value;
      } else if (key === "testMatch") {
        const value = matches(unwrap(property.initializer));
        if (!value) return UNREADABLE;
        result.matches = value;
      } else if (key === "projects") {
        const list = unwrap(property.initializer);
        if (!ts.isArrayLiteralExpression(list)) return UNREADABLE;
        const projects: Discovery[] = [];
        for (const element of list.elements) {
          const project = read(element, depthLeft - 1);
          if (project === UNREADABLE) return UNREADABLE;
          projects.push(project);
        }
        result.projects = projects;
      }
    }
    return result;
  };
  return read(exported, 3);
}
