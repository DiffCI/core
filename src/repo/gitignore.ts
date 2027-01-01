/**
 * A deliberately small, fail-closed reader for `.gitignore` entries. It only answers whether a file
 * that is missing from the checkout is one the repository says is generated, so DiffCI can scope the
 * missing edge instead of treating it as an unknown hole. Unsupported positive patterns are skipped,
 * and an unsupported negative rule makes no path ignorable rather than guessing that a source file
 * is external. A supported negation re-includes a path even below an excluded directory, which Git
 * would not do; that only ever reports a generated file as not ignored, which keeps it fail-closed.
 */
import { posix } from "node:path";
import ts from "typescript";

interface IgnoreRules { rules: Array<{ pattern: RegExp; negated: boolean }>; unknownNegation: boolean }

function parseRules(text: string): IgnoreRules {
  const rules: IgnoreRules["rules"] = [];
  let unknownNegation = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    // Escapes and character classes have Git-specific rules. Refusing them is safer than a
    // partial translation that could misclassify a real first-party module as generated.
    if (!line || /[\\[\]]/.test(line)) { if (negated) unknownNegation = true; continue; }
    const directory = line.endsWith("/");
    if (directory) line = line.slice(0, -1);
    const anchored = line.startsWith("/") || line.includes("/");
    line = line.replace(/^\//, "");
    let source = "";
    for (let index = 0; index < line.length; index += 1) {
      const char = line[index]!;
      if (char === "*" && line[index + 1] === "*") {
        if (line[index + 2] === "/") { source += "(?:.*/)?"; index += 2; }
        else { source += ".*"; index += 1; }
      } else if (char === "*") source += "[^/]*";
      else if (char === "?") source += "[^/]";
      // Backslashes were refused above; escaping them as well keeps this a complete escape on its own.
      else source += char.replace(/[.*+^${}()|\\]/g, "\\$&");
    }
    try {
      rules.push({ pattern: new RegExp(`${anchored ? "^" : "(?:^|.*/)"}${source}${directory ? "(?:/.*)?$" : "$"}`), negated });
    } catch { if (negated) unknownNegation = true; }
  }
  return { rules, unknownNegation };
}

/** Matches repository-relative paths against the root `.gitignore` only. */
export function rootGitIgnoreMatcher(read: (path: string) => string | undefined): (path: string) => boolean {
  const { rules, unknownNegation } = parseRules(read(".gitignore") ?? "");
  return (path) => {
    if (unknownNegation) return false;
    let ignored = false;
    for (const rule of rules) if (rule.pattern.test(path)) ignored = !rule.negated;
    return ignored;
  };
}

/**
 * Matches repository-relative paths against the root `.gitignore` and every nested `.gitignore` on the
 * path's ancestor directories, deeper files taking precedence as in Git. A nested file's patterns are
 * relative to its own directory. Files are read at most once, and each path is matched at most once: the graph
 * asks about every ancestor directory of every import target, which was half of Strapi's graph time.
 */
export function gitIgnoreMatcher(read: (path: string) => string | undefined): (path: string) => boolean {
  const cache = new Map<string, IgnoreRules>();
  const rulesFor = (directory: string): IgnoreRules => {
    let found = cache.get(directory);
    if (!found) {
      found = parseRules(read(directory ? `${directory}/.gitignore` : ".gitignore") ?? "");
      cache.set(directory, found);
    }
    return found;
  };
  const match = (path: string): boolean => {
    const parts = path.split("/");
    let ignored = false;
    for (let depth = 0; depth < parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join("/");
      const { rules, unknownNegation } = rulesFor(directory);
      if (unknownNegation) return false;
      const relativePath = parts.slice(depth).join("/");
      for (const rule of rules) if (rule.pattern.test(relativePath)) ignored = !rule.negated;
    }
    return ignored;
  };
  const answers = new Map<string, boolean>();
  return (path) => {
    let ignored = answers.get(path);
    if (ignored === undefined) answers.set(path, ignored = match(path));
    return ignored;
  };
}

const TEST_TITLE_CALL = /(?:^|\.)(?:test|it|describe|suite)(?:\.(?:only|skip|todo|concurrent))?$/;
/** A call that may compare the object it is given with files on disk. */
const ASSERTION = /assert|expect|should|equal|match|compare|check|verify|diff|snapshot/i;
const PATTERN_ASSERTION = /(?:^|\.)(?:match|doesNotMatch|throws|rejects|toMatch|toThrow)$/;
const WRITER = /(?:^|\.)(?:write|append)\w*$/i;
const PATH_JOIN = /(?:^|\.)(?:join|resolve)$/;

/** A plain path literal that names some other directory's `.gitignore`, wherever it is joined to. */
function namesAnotherGitignore(text: string, target: string): boolean {
  if (!/^[\w@./-]+\/\.gitignore$/.test(text)) return false;
  const named = posix.normalize(text).replace(/^(?:\.{0,2}\/)+/, "");
  return target !== named && !target.endsWith(`/${named}`);
}

/** Whether this literal is one of the forms that cannot make the test read `target`. */
function harmlessMention(node: ts.Node, target: string, source: ts.SourceFile): boolean {
  if (ts.isStringLiteralLike(node) && namesAnotherGitignore(node.text, target)) return true;
  // A key of an object handed to a helper describes a fixture's files: `commit({ ".gitignore": "dist/\n" })`.
  // Inside an assertion the same object could be compared with the real file.
  if (ts.isStringLiteral(node) && ts.isPropertyAssignment(node.parent) && node.parent.name === node) {
    let passed = false;
    for (let up: ts.Node = node.parent; up.parent; up = up.parent) {
      if (ts.isFunctionLike(up) || ts.isStatement(up)) break;
      if (!ts.isCallExpression(up.parent) || up.parent.expression === up) continue;
      if (ASSERTION.test(up.parent.expression.getText(source))) return false;
      passed = true;
    }
    return passed;
  }
  let argument: ts.Node = node;
  // `write(join(dir, ".gitignore"), text)`: the joined path is the argument.
  if (ts.isStringLiteralLike(node)) {
    while (ts.isCallExpression(argument.parent) && argument.parent.expression !== argument && PATH_JOIN.test(argument.parent.expression.getText(source))) argument = argument.parent;
  }
  const call = argument.parent;
  if (!ts.isCallExpression(call)) return false;
  const index = call.arguments.indexOf(argument as ts.Expression);
  if (index < 0) return false;
  const callee = call.expression.getText(source);
  if (ts.isRegularExpressionLiteral(node)) return PATTERN_ASSERTION.test(callee);
  if (!ts.isStringLiteralLike(node)) return false;
  // The title of a test, not a path it opens.
  if (argument === node && index === 0 && TEST_TITLE_CALL.test(callee)) {
    return call.arguments.some((value) => ts.isArrowFunction(value) || ts.isFunctionExpression(value));
  }
  // The path a file is written to, with its content after it. Writing does not observe the old content.
  return posix.basename(node.text) === ".gitignore" && WRITER.test(callee) && index < call.arguments.length - 1;
}

/**
 * Whether a test file could read the `.gitignore` at `target`. Many tests only mention the name: they write
 * one into a temporary fixture, or say it in a title or a comment, and an edit to the repository's own file
 * cannot change them. Only those recognised forms are dismissed; any other mention, and any mention in a
 * language this does not parse, counts as a read.
 */
export function mayReadGitignore(testPath: string, content: string, target: string): boolean {
  if (!content.includes(".gitignore")) return false;
  if (!/\.[cm]?[jt]sx?$/i.test(testPath)) return true;
  const source = ts.createSourceFile(testPath, content, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): boolean => {
    if (ts.isStringLiteralLike(node) || ts.isRegularExpressionLiteral(node) || ts.isTemplateHead(node)
      || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node)) {
      const names = node.text.includes(".gitignore") || node.getText(source).includes(".gitignore");
      return names && !harmlessMention(node, target, source);
    }
    return ts.forEachChild(node, (child) => visit(child) || undefined) ?? false;
  };
  return visit(source);
}
