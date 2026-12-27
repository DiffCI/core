import ts from "typescript";

/**
 * The runner's OWN test universe — what the configured test runner can actually execute.
 *
 * WHY THIS EXISTS (defect 17, found 2026-08-31 closing M2 on the ts-jest mutation result).
 *
 * `test-discovery` answered "what looks like a test?" by scanning the tree for `.test.`/`.spec.`
 * files and UNIONING that with whatever globs a config declared. On `kulshekhar/ts-jest` that
 * reported a universe of 40 when jest executes 20: its `jest.config.ts` declares
 * `testMatch: ['<rootDir>/src/**\/*.spec.ts']`, but
 *
 *   1. `<rootDir>/` was never stripped, so the declared glob matched NOTHING - a repo-relative path
 *      never contains that token; and
 *   2. even had it matched, the conventional defaults were unioned on top, so 20 `e2e/` and
 *      `examples/` spec files that jest is configured never to touch stayed in the universe.
 *
 * On that repository the damage was confined to reporting, because none of the extra 20 was ever
 * selected. That was luck. A change under `e2e/` could have led DiffCI to select files the runner
 * ignores - selection that looks like coverage and detects nothing.
 *
 * THE SAFETY DIRECTION, which governs every decision in this file.
 *
 * Narrowing the modelled universe is the DANGEROUS direction. A test DiffCI cannot see is a test it
 * cannot select, and an unselected test that the runner would have run is exactly the shape of a
 * false green. Over-inclusion only wastes compute.
 *
 * So a declaration may replace the defaults ONLY when it was completely understood. The moment an
 * element is a spread, an unresolved identifier, a template with an unresolved part or a call, `complete` goes
 * false and the caller keeps the old over-inclusive union. Half-understanding a config must never be
 * enough to hide a test.
 *
 * STATIC ONLY. Config files are repository code and are never imported or executed.
 */

/** Jest's repo-root token. */
const ROOT_DIR = "<rootDir>";

function stripRootDir(value: string): string {
  return value.startsWith(ROOT_DIR) ? value.slice(ROOT_DIR.length).replace(/^\//, "") : value;
}

/**
 * Jest replaces a leading `<rootDir>` in `testPathIgnorePatterns` with the absolute root directory.
 * Ignore sources are matched against "/" + the repo-relative path, so the root becomes an anchored
 * "^/". Anchoring keeps `<rootDir>/e2e/` from also ignoring `packages/a/e2e/`. A `<rootDir>` that
 * is not at the front stays literal, as it does in jest.
 */
function rootDirIgnoreSource(source: string): string {
  return source.startsWith(ROOT_DIR) ? `^/${source.slice(ROOT_DIR.length).replace(/^\/+/, "")}` : source;
}

export interface ExtractedTestPatterns {
  /** Declared test globs, `<rootDir>/` stripped. */
  includes: string[];
  /** Every `include` / `testMatch` value was statically read. */
  includesComplete: boolean;
  /** Vitest `exclude` globs. */
  excludeGlobs: string[];
  /** Jest `testPathIgnorePatterns` — REGEX sources, not globs. */
  ignoreRegexSources: string[];
  /** Jest `roots`, repo-relative. Empty means no root restriction. */
  roots: string[];
  /** Every `roots` value was statically read. */
  rootsComplete: boolean;
  /** The config declared `include`/`testMatch` at all. If false it is relying on runner defaults. */
  declaresTests: boolean;
  /**
   * Every element of every declaration read was a plain string literal this scanner resolved.
   * ONLY a complete declaration may narrow the universe. See the safety note above.
   */
  complete: boolean;
}

/** Blanks comments so a commented-out glob is not lifted. */
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const two = source.slice(i, i + 2);
    if (two === "//") {
      const end = source.indexOf("\n", i);
      if (end === -1) break;
      out += "\n";
      i = end + 1;
    } else if (two === "/*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) break;
      out += " ".repeat(end + 2 - i);
      i = end + 2;
    } else if (source[i] === "'" || source[i] === '"' || source[i] === "`") {
      const quote = source[i]!;
      let j = i + 1;
      while (j < source.length && source[j] !== quote) j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, Math.min(j + 1, source.length));
      i = j + 1;
    } else {
      out += source[i];
      i++;
    }
  }
  return out;
}

/**
 * Blanks `coverage: { ... }` blocks.
 *
 * Their `include` lists INSTRUMENTED SOURCE files, not tests. Lifting it would classify the whole
 * `src/` tree as tests.
 */
export function blankCoverageBlocks(source: string): string {
  let out = source;
  for (;;) {
    const m = /\bcoverage\s*:\s*\{/.exec(out);
    if (!m) return out;
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < out.length; i++) {
      if (out[i] === "{") depth++;
      else if (out[i] === "}") {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close === -1) return out;
    out = out.slice(0, m.index) + " ".repeat(close + 1 - m.index) + out.slice(close + 1);
  }
}

/** A single-quoted, double-quoted or NON-interpolated template literal, and nothing else. */
const PLAIN_LITERAL = /^(?:'([^'\n]*)'|"([^"\n]*)"|`([^`\n$]*)`)$/;

/** A one-line template literal without escapes, whose `${NAME}` parts may be literal constants. */
const TEMPLATE_LITERAL = /^`([^`\n\\]*)`$/;

/** The text of a template whose every substitution is a known literal constant, e.g. `tests/*.${ext}`. */
function resolvedTemplate(element: string, literals: ReadonlyMap<string, string>): string | undefined {
  const body = TEMPLATE_LITERAL.exec(element)?.[1];
  if (body === undefined) return undefined;
  let known = true;
  const text = body.replace(/\$\{\s*([^{}]*?)\s*\}/g, (_part, name: string) => {
    const value = literals.get(name);
    if (value === undefined) known = false;
    return value ?? "";
  });
  // Checked on the template itself: a resolved value may legitimately contain "${".
  return known && !body.replace(/\$\{[^{}]*\}/g, "").includes("${") ? text : undefined;
}

function literalConstantValue(value: ts.Expression): string | undefined {
  while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value)
    || ts.isNonNullExpression(value) || ts.isTypeAssertionExpression(value)) value = value.expression;
  return ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value) ? value.text : undefined;
}

/**
 * Only a unique top-level `const NAME = "literal"` can be substituted into a config declaration.
 * A whole-source regex would accidentally lift a nested binding with the same name, letting it
 * overwrite a dynamic outer binding that the exported config actually reads.
 */
function topLevelLiteralConstants(source: string): Map<string, string> {
  const ast = ts.createSourceFile("config.ts", source, ts.ScriptTarget.Latest, true);
  const values = new Map<string, string>();
  const declared = new Set<string>();
  const duplicate = new Set<string>();
  for (const statement of ast.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      const name = declaration.name.text;
      if (declared.has(name)) {
        duplicate.add(name);
        values.delete(name);
        continue;
      }
      declared.add(name);
      if (!declaration.initializer) continue;
      const value = literalConstantValue(declaration.initializer);
      if (value !== undefined) values.set(name, value);
    }
  }
  for (const name of duplicate) values.delete(name);
  // The config may read a parameter or inner binding of the same name instead, so a name bound more
  // than once anywhere in the file is not resolved.
  const bindings = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) {
      bindings.set(node.name.text, (bindings.get(node.name.text) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  for (const [name, count] of bindings) if (count > 1) values.delete(name);
  return values;
}

/**
 * Lift the runner's declared universe out of a config file.
 *
 * Never throws, never executes. Unreadable input yields `complete: false`, which the caller must
 * treat as "keep the wide default universe".
 */
export function extractTestPatterns(source: string): ExtractedTestPatterns {
  const stripped = blankCoverageBlocks(stripComments(source));

  const arrayBodyAt = (open: number): string | undefined => {
    let depth = 0;
    for (let i = open; i < stripped.length; i++) {
      if (stripped[i] === "[") depth++;
      else if (stripped[i] === "]") {
        depth--;
        if (depth === 0) return stripped.slice(open + 1, i);
      }
    }
    return undefined;
  };

  // `const patterns = [ ... ]` so `include: patterns` can be resolved.
  const arrays = new Map<string, string>();
  for (const m of stripped.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\[/g)) {
    const body = arrayBodyAt(m.index + m[0].length - 1);
    if (body !== undefined) arrays.set(m[1]!, body);
  }
  // Configs commonly keep one exceptional pattern in a same-file constant:
  // `const FUZZ = "**/*.fuzz.test.*"; exclude: [FUZZ]`. A literal top-level const is just as
  // static as an inline string; mutable, nested and duplicate bindings stay unreadable.
  const literals = topLevelLiteralConstants(source);
  // `configDefaults` is a named Vitest export, not an arbitrary local object. Its default exclude
  // list can only remove tests from the documented default suite, so custom exclusions around it
  // remain statically safe without evaluating repository code.
  const vitestConfigDefaultNames = new Set<string>();
  for (const m of stripped.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*["']vitest\/config["']/g)) {
    for (const item of m[1]!.split(",")) {
      const binding = /^\s*configDefaults(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(item);
      if (binding) vitestConfigDefaultNames.add(binding[1] ?? "configDefaults");
    }
  }

  /** Split on TOP-LEVEL commas, so a nested call or array stays one element. */
  const elementsOf = (body: string): string[] => {
    const out: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (ch === "[" || ch === "(" || ch === "{") depth++;
      else if (ch === "]" || ch === ")" || ch === "}") depth--;
      else if (ch === "," && depth === 0) {
        out.push(body.slice(start, i));
        start = i + 1;
      }
    }
    out.push(body.slice(start));
    return out.map((e) => e.trim()).filter((e) => e.length > 0);
  };

  let complete = true;
  let includesComplete = true;
  let rootsComplete = true;
  const markIncomplete = (key: string): void => {
    complete = false;
    if (key === "include" || key === "testMatch") includesComplete = false;
    if (key === "roots") rootsComplete = false;
  };

  const literalsOf = (body: string, key: string): string[] => {
    const out: string[] = [];
    for (const element of elementsOf(body)) {
      const m = PLAIN_LITERAL.exec(element);
      const template = m ? undefined : resolvedTemplate(element, literals);
      const configDefaultsExclude = /^\.\.\.\s*([A-Za-z_$][\w$]*)\.exclude$/.exec(element);
      if (m) {
        out.push(m[1] ?? m[2] ?? m[3] ?? "");
      } else if (template !== undefined) {
        out.push(template);
      } else if (/^[A-Za-z_$][\w$]*$/.test(element) && literals.has(element)) {
        out.push(literals.get(element)!);
      } else if (key === "exclude" && configDefaultsExclude && vitestConfigDefaultNames.has(configDefaultsExclude[1]!)) {
        // Vitest's documented configDefaults.exclude only removes files from the default suite.
        // Omitting it can over-select, but can never hide a test, and preserves the custom literals.
        continue;
      } else {
        // A spread, an unknown identifier, a template with an unknown part, a call. Not understood.
        markIncomplete(key);
      }
    }
    return out;
  };

  /** Returns undefined when the key is absent; [] when present but unreadable. */
  const readKey = (key: string): string[] | undefined => {
    let found: string[] | undefined;
    const re = new RegExp(`\\b${key}\\s*:\\s*(\\[|([A-Za-z_$][\\w$]*))`, "g");
    for (const m of stripped.matchAll(re)) {
      found ??= [];
      if (m[1] === "[") {
        const body = arrayBodyAt(m.index + m[0].length - 1);
        if (body === undefined) {
          markIncomplete(key);
          continue;
        }
        found.push(...literalsOf(body, key));
      } else if (m[2] !== undefined && arrays.has(m[2])) {
        found.push(...literalsOf(arrays.get(m[2])!, key));
      } else if (key === "exclude" && m[2] !== undefined && vitestConfigDefaultNames.has(m[2]!) && /^\s*\.exclude\b/.test(stripped.slice(m.index + m[0].length))) {
        // Direct `exclude: configDefaults.exclude` is the same known Vitest default list.
        continue;
      } else {
        markIncomplete(key);
      }
    }
    return found;
  };

  const rawInclude = readKey("include");
  const rawTestMatch = readKey("testMatch");
  const declaresTests = rawInclude !== undefined || rawTestMatch !== undefined;

  const includes: string[] = [];
  for (const raw of [...(rawInclude ?? []), ...(rawTestMatch ?? [])]) {
    // A literal filename is a valid include too. Dropping it while retaining another
    // wildcard would incorrectly mark a partial test universe as complete.
    // Negations are omitted conservatively: retaining their positive matches is wider.
    if (raw.startsWith("!")) continue;
    if (!raw.length) { markIncomplete("include"); continue; }
    const value = stripRootDir(raw);
    if (value.includes(ROOT_DIR)) {
      // `<rootDir>` somewhere other than the front - not resolvable without evaluating the config.
      markIncomplete("include");
      continue;
    }
    includes.push(value);
  }
  // A declaration that yielded no usable glob is a declaration we failed to read.
  if (declaresTests && includes.length === 0) markIncomplete("include");

  const roots = (readKey("roots") ?? [])
    .map(stripRootDir)
    .map((r) => r.replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((r) => {
      const valid = r.length > 0 && !r.includes(ROOT_DIR);
      if (!valid) markIncomplete("roots");
      return valid;
    });

  return {
    includes: Array.from(new Set(includes)),
    includesComplete,
    excludeGlobs: Array.from(new Set((readKey("exclude") ?? []).map(stripRootDir).filter((g) => g.length > 0 && !g.includes(ROOT_DIR)))),
    ignoreRegexSources: Array.from(new Set((readKey("testPathIgnorePatterns") ?? []).map(rootDirIgnoreSource))),
    roots,
    rootsComplete,
    declaresTests,
    complete,
  };
}

/**
 * Compile jest `testPathIgnorePatterns` to regexes.
 *
 * They are regex sources matched against the test path, and jest matches them against the ABSOLUTE
 * path - which is why the default is `/node_modules/` with leading and trailing slashes. Repo-relative
 * paths are therefore tested with a leading "/" prepended, so the same sources mean the same thing.
 * An uncompilable source is DROPPED rather than thrown: an ignore we cannot read must not silently
 * become an ignore-everything.
 */
export function compileIgnoreRegexes(sources: readonly string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const source of sources) {
    try {
      out.push(new RegExp(source));
    } catch {
      // Not a regex we can honour. Leaving it out keeps the universe WIDER, which is the safe side.
    }
  }
  return out;
}

/** True when `path` is ignored by any of `regexes`, using jest's absolute-path convention. */
export function isIgnoredPath(path: string, regexes: readonly RegExp[]): boolean {
  const absoluteish = path.startsWith("/") ? path : `/${path}`;
  return regexes.some((r) => r.test(absoluteish));
}

/** True when `path` lies under one of `roots`. An empty `roots` means no restriction. */
export function isUnderRoots(path: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return true;
  return roots.some((root) => root === "" || root === "." || path === root || path.startsWith(`${root}/`));
}
