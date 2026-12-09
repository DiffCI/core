// SPDX-License-Identifier: MIT
// Issue #350: a Vitest config edit that only changes built-in reporters or raises `testTimeout` does not
// change which test files Vitest collects, so it need not force the full suite.
import ts from "typescript";

/** Reporters that ship with Vitest. A custom reporter is code, so it never qualifies. */
const BUILTIN_REPORTERS = new Set([
  "default", "basic", "verbose", "dot", "tap", "tap-flat", "junit", "json", "html", "hanging-process", "github-actions", "agent", "blob", "tree",
]);
/** Vitest's default `testTimeout`, which applies when the option is absent. */
const DEFAULT_TEST_TIMEOUT = 5000;

interface ReadConfig {
  /** Tokens of the file with the allowlisted properties removed. */
  rest: string[];
  /** `undefined` when the property is absent. */
  reporters: string[] | undefined;
  timeout: number | undefined;
}

function propertyName(prop: ts.ObjectLiteralElementLike): string | undefined {
  if (!ts.isPropertyAssignment(prop)) return undefined;
  const name = prop.name;
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

function configObject(sf: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  let found: ts.ObjectLiteralExpression | undefined;
  let count = 0;
  for (const stmt of sf.statements) {
    if (!ts.isExportAssignment(stmt) || stmt.isExportEquals) continue;
    count++;
    let expr = stmt.expression;
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "defineConfig" && expr.arguments.length === 1) expr = expr.arguments[0];
    if (ts.isSatisfiesExpression(expr) || ts.isAsExpression(expr)) expr = expr.expression;
    if (ts.isObjectLiteralExpression(expr)) found = expr;
  }
  return count === 1 ? found : undefined;
}

function tokens(text: string): string[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const out: string[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) out.push(scanner.getTokenText());
  return out;
}

function readConfig(path: string, source: string): ReadConfig | undefined {
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const root = configObject(sf);
  if (!root) return undefined;
  const testProps = root.properties.filter((p) => propertyName(p) === "test");
  if (testProps.length !== 1 || root.properties.some((p) => !propertyName(p) && !ts.isShorthandPropertyAssignment(p) && !ts.isSpreadAssignment(p) && !ts.isMethodDeclaration(p))) return undefined;
  const test = (testProps[0] as ts.PropertyAssignment).initializer;
  if (!ts.isObjectLiteralExpression(test)) return undefined;
  let reporters: string[] | undefined;
  let timeout: number | undefined;
  const cuts: Array<[number, number]> = [];
  for (const [index, prop] of test.properties.entries()) {
    const name = propertyName(prop);
    if (name !== "reporters" && name !== "testTimeout") continue;
    const init = (prop as ts.PropertyAssignment).initializer;
    if (name === "testTimeout") {
      if (timeout !== undefined || !ts.isNumericLiteral(init)) return undefined;
      timeout = Number(init.text);
    } else {
      if (reporters !== undefined) return undefined;
      const items = ts.isArrayLiteralExpression(init) ? [...init.elements] : [init];
      const names: string[] = [];
      for (const item of items) {
        if (!ts.isStringLiteral(item) && !ts.isNoSubstitutionTemplateLiteral(item)) return undefined;
        names.push(item.text);
      }
      reporters = names;
    }
    const next = test.properties[index + 1];
    cuts.push([prop.getStart(sf), next ? next.getStart(sf) : prop.getEnd()]);
  }
  // A later property that follows the cut must not be swallowed by a trailing-comma edge case.
  let text = source;
  for (const [from, to] of cuts.sort((a, b) => b[0] - a[0])) text = text.slice(0, from) + text.slice(to);
  return { rest: tokens(text).filter((t) => t !== ","), reporters, timeout };
}

/**
 * Whether the edit from `before` to `after` of a root `vitest.config.*` only swaps built-in reporters
 * or raises `testTimeout`. Anything not read statically, or any other difference, returns false.
 */
export function vitestConfigIsSelectionNeutral(path: string, before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined || !/^vitest\.config\.[cm]?[jt]s$/.test(path)) return false;
  const oldConfig = readConfig(path, before);
  const newConfig = readConfig(path, after);
  if (!oldConfig || !newConfig) return false;
  if (oldConfig.rest.length !== newConfig.rest.length || oldConfig.rest.some((t, i) => t !== newConfig.rest[i])) return false;
  const builtIn = (names: string[] | undefined) => names === undefined || names.every((n) => BUILTIN_REPORTERS.has(n));
  if (!builtIn(oldConfig.reporters) || !builtIn(newConfig.reporters)) return false;
  // Lowering the timeout can fail a test the plan did not select; raising it cannot.
  return (newConfig.timeout ?? DEFAULT_TEST_TIMEOUT) >= (oldConfig.timeout ?? DEFAULT_TEST_TIMEOUT);
}
