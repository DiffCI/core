// SPDX-License-Identifier: MIT
/**
 * Source entry points a file runs in a child Node process (DiffCI/core#363 finding 3, 2026-12-18).
 *
 * WHY. A test that runs `spawn(process.execPath, ["src/index.ts"])` executes that entry point and everything
 * it imports, but no import statement says so: the graph had no edge, and the test was never selected for a
 * change it runs. In QM, `test/pre-baseline-refusal.test.ts` (`execFile(process.execPath,
 * ["src/migrate-main.ts"])`) was skipped on 17 commits whose change the entry point reached. In DiffCI/core#432
 * the entry is `join(ROOT, "src", "client", "cli.ts")` with `ROOT` built from `import.meta.url`, and a CI
 * failure in a test the pre-push selection had left out followed.
 *
 * WHAT. Calls of `spawn`/`spawnSync`/`execFile`/`execFileSync`/`execa`/`execaSync` whose program is Node
 * (`process.execPath`, or `"node"`, `"tsx"`, `"ts-node"`, `"npx tsx"`), `exec`/`execSync` of a command
 * string starting so, and `fork`/`execaNode` of a module. Node's options are skipped (`--import tsx` takes a
 * value) up to the first positional argument, the entry point. An argument is a string literal, a template
 * or concatenation of literals, a single `const`, or a path knownPathBases evaluates (`__dirname`,
 * `import.meta.url` and `join`/`resolve` of those with literals). A path relative to the child's working
 * directory is resolved against the literal `cwd` option, or, without one, against every directory a test
 * runner plausibly starts in (the repository root, the nearest package.json directory, the file's own
 * directory): an edge to each that exists. `-e`/`--eval`/`-p` scripts contribute each literal relative
 * `import()`/`require()`/`from` specifier, resolved the same way.
 *
 * Conservative: an entry point (or an eval script) DiffCI cannot evaluate, a non-literal argument before it,
 * or a source path that exists nowhere, is reported as unresolved, which the graph records as a computed
 * load of the spawning file (ImpactAnalyzer COMPUTED_IMPORT: its tests run on every non-documentation
 * change). Programs other than Node (git, npm) are out of scope and add nothing.
 */
import { posix } from "node:path";
import ts from "typescript";
import { pathBaseEvaluator } from "./file-references.js";

/** Candidate repository-relative paths for one thing the child runs. */
export interface SpawnTarget {
  /** Repository-relative paths, any of which may be the file (each is resolved separately; every one that
   * exists gets an edge). */
  paths: string[];
  /** A relative path under a working directory DiffCI does not know: any source file ending with it. */
  suffix?: string;
  /** True when one of the paths must exist (a source extension, an eval specifier); false for a guess. */
  required: boolean;
  /** How the target was named, for the unresolved record. */
  text: string;
}

export interface SpawnAnalysis {
  targets: SpawnTarget[];
  /** Spawns of Node whose entry point cannot be determined. */
  unresolved: string[];
}

const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/i;
const SPAWN_CALL = /\b(?:spawn|spawnSync|execFile|execFileSync|fork|exec|execSync|execa|execaSync|execaNode)\b/;
const NODE_HINT = /\bexecPath\b|["'`](?:node|tsx|ts-node|npx)\b|\bfork\s*\(|\bexecaNode\s*\(/;

/** Node options that take the next argument as their value (written without `=`). */
const VALUE_FLAGS = new Set([
  "--import", "--loader", "--experimental-loader", "-r", "--require", "--conditions", "-C", "--env-file", "--env-file-if-exists",
  "--input-type", "--inspect-port", "--watch-path", "--test-reporter", "--test-reporter-destination", "--test-name-pattern",
  "--test-skip-pattern", "--test-concurrency", "--test-shard", "--title", "--redirect-warnings", "--cpu-prof-dir", "--heap-prof-dir",
  "--diagnostic-dir", "--report-dir", "--stack-size", "--max-old-space-size", "--tsconfig", "--disable-warning",
]);
const EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);
const NODE_PROGRAMS = new Set(["node", "tsx", "ts-node", "ts-node-esm", "bun"]);

/** Whether `content` may spawn Node at all; callers pre-filter files with it before parsing. */
export function maySpawnNode(content: string): boolean {
  return SPAWN_CALL.test(content) && NODE_HINT.test(content);
}

type Token = { text: string } | { repo: string } | { unknown: string } | { execPath: true };

/**
 * The entry points `content` (the file at repository-relative `filePath`) runs in child Node processes.
 * `defaultCwds` are the repository-relative directories a child without a `cwd` option may start in.
 */
export function spawnedEntries(content: string, filePath: string, defaultCwds: readonly string[]): SpawnAnalysis {
  const result: SpawnAnalysis = { targets: [], unresolved: [] };
  if (!maySpawnNode(content)) return result;
  const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, /\.tsx$/i.test(filePath) ? ts.ScriptKind.TSX : /\.[cm]?ts$/i.test(filePath) ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  const { evaluate } = pathBaseEvaluator(source, filePath);
  const fileDir = posix.dirname(filePath) === "." ? "" : posix.dirname(filePath);

  // Names bound exactly once, by a `const` with an initializer: those can be followed.
  const declarations = new Map<string, number>();
  const consts = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      declarations.set(node.name.text, (declarations.get(node.name.text) ?? 0) + 1);
      if (node.initializer && ts.isVariableDeclarationList(node.parent) && node.parent.flags & ts.NodeFlags.Const) consts.set(node.name.text, node.initializer);
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) declarations.set(node.name.text, 2);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const constOf = (name: string) => declarations.get(name) === 1 ? consts.get(name) : undefined;

  const unwrap = (node: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
    return node;
  };
  const describe = (node: ts.Node) => node.getText(source).replace(/\s+/g, " ").slice(0, 120);
  const importMetaUrl = (node: ts.Expression) => ts.isPropertyAccessExpression(node) && node.name.text === "url" && ts.isMetaProperty(node.expression);
  const inside = (path: string) => {
    const normal = posix.normalize(path || ".");
    return normal.startsWith("..") || posix.isAbsolute(normal) ? undefined : normal === "." ? "" : normal;
  };

  const token = (input: ts.Expression, depth = 0): Token => {
    const node = unwrap(input);
    if (depth > 8) return { unknown: describe(node) };
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { text: node.text };
    if (ts.isPropertyAccessExpression(node) && node.name.text === "execPath" && ts.isIdentifier(node.expression) && node.expression.text === "process") return { execPath: true };
    const known = evaluate(node);
    if (known !== undefined) return { repo: known };
    if (ts.isIdentifier(node)) {
      const initializer = constOf(node.text);
      return initializer ? token(initializer, depth + 1) : { unknown: describe(node) };
    }
    if (ts.isTemplateExpression(node)) {
      let text = node.head.text;
      for (const span of node.templateSpans) {
        const part = token(span.expression, depth + 1);
        if (!("text" in part)) return { unknown: describe(node) };
        text += part.text + span.literal.text;
      }
      return { text };
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = token(node.left, depth + 1);
      const right = token(node.right, depth + 1);
      return "text" in left && "text" in right ? { text: left.text + right.text } : { unknown: describe(node) };
    }
    // new URL("./x.ts", import.meta.url), its .pathname/.href, and fileURLToPath of either.
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" && node.arguments?.length === 2 && importMetaUrl(unwrap(node.arguments[1]!))) {
      const relative = token(node.arguments[0]!, depth + 1);
      if ("text" in relative && !relative.text.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(relative.text)) {
        const path = inside(posix.join(fileDir || ".", relative.text));
        if (path !== undefined) return { repo: path };
      }
      return { unknown: describe(node) };
    }
    if (ts.isPropertyAccessExpression(node) && (node.name.text === "pathname" || node.name.text === "href")) {
      const target = token(node.expression, depth + 1);
      return "repo" in target ? target : { unknown: describe(node) };
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;
      if (callee === "fileURLToPath" && node.arguments.length === 1) {
        const target = token(node.arguments[0]!, depth + 1);
        return "repo" in target ? target : { unknown: describe(node) };
      }
      // join("src", "x.ts") / resolve("src/x.ts"): literals only, relative to the working directory.
      if ((callee === "join" || callee === "resolve") && node.arguments.length > 0) {
        const parts = node.arguments.map((argument) => token(argument, depth + 1));
        // join(root, "src", "cli.ts") where `root` is a local const knownPathBases does not see (it reads
        // top-level ones only) but whose own initializer it evaluates.
        const [base, ...rest] = parts;
        if (base && "repo" in base && rest.every((part) => "text" in part && !part.text.startsWith("/"))) {
          const path = inside(posix.join(base.repo || ".", ...rest.map((part) => (part as { text: string }).text)));
          if (path !== undefined) return { repo: path };
        }
        if (parts.every((part) => "text" in part)) {
          const texts = parts.map((part) => (part as { text: string }).text);
          if (callee === "resolve" && texts.slice(1).some((text) => text.startsWith("/"))) return { unknown: describe(node) };
          return { text: posix.join(...texts) };
        }
      }
    }
    return { unknown: describe(node) };
  };

  /** Working directories from a spawn's options: a literal `cwd`, the defaults without one, undefined when unknown. */
  const workingDirectories = (options: ts.Expression | undefined, depth = 0): string[] | undefined => {
    if (!options) return [...defaultCwds];
    let node = unwrap(options);
    if (ts.isIdentifier(node)) {
      const initializer = constOf(node.text);
      if (!initializer || depth > 4) return undefined;
      return workingDirectories(initializer, depth + 1);
    }
    if (!ts.isObjectLiteralExpression(node)) return undefined;
    let cwd: ts.Expression | undefined;
    let spread = false;
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) { spread = true; cwd = undefined; continue; }
      const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : undefined;
      if (name !== "cwd") continue;
      if (ts.isPropertyAssignment(property)) cwd = property.initializer;
      else if (ts.isShorthandPropertyAssignment(property)) cwd = property.name;
      else return undefined;
      spread = false;
    }
    if (!cwd) return spread ? undefined : [...defaultCwds];
    node = cwd;
    const value = token(node);
    if ("repo" in value) return [value.repo];
    if ("text" in value && !value.text.startsWith("/")) {
      return [...new Set(defaultCwds.map((base) => inside(posix.join(base || ".", value.text))).filter((path): path is string => path !== undefined))];
    }
    return undefined;
  };

  const addPath = (value: Token, cwds: string[] | undefined, required: boolean, what: string): void => {
    if ("repo" in value) {
      result.targets.push({ paths: [value.repo], required, text: value.repo });
      return;
    }
    if (!("text" in value)) return;
    const text = value.text;
    if (text.startsWith("/") || /^[a-z]:[\\/]/i.test(text) || /^[a-z][a-z0-9+.-]*:/i.test(text)) {
      if (required) result.unresolved.push(`${what} runs ${text}, an absolute path`);
      return;
    }
    if (cwds) {
      const paths = [...new Set(cwds.map((base) => inside(posix.join(base || ".", text))).filter((path): path is string => path !== undefined))];
      result.targets.push({ paths, required, text });
    } else {
      const suffix = posix.normalize(text).replace(/^(?:\.\.\/)+/, "").replace(/^\.\//, "");
      result.targets.push({ paths: [], suffix, required, text });
    }
  };

  const evalScript = (script: Token | undefined, cwds: string[] | undefined, what: string): void => {
    if (!script || !("text" in script)) {
      result.unresolved.push(`${what} evaluates a script DiffCI cannot read`);
      return;
    }
    const text = script.text;
    const specifiers = [
      ...text.matchAll(/\b(?:import|require)\s*\(\s*(["'`])([^"'`$]+)\1\s*\)/g),
      ...text.matchAll(/\bfrom\s*(["'`])([^"'`$]+)\1/g),
      ...text.matchAll(/\bimport\s*(["'`])([^"'`$]+)\1/g),
    ].map((match) => match[2]!);
    if (/\b(?:import|require)\s*\(\s*(?!["'`][^"'`$]+["'`]\s*\))/.test(text)) result.unresolved.push(`${what} evaluates a script with a computed import`);
    for (const specifier of specifiers) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) addPath({ text: specifier }, cwds, true, what);
      else if (specifier.startsWith("/")) result.unresolved.push(`${what} evaluates a script that imports ${specifier}, an absolute path`);
    }
  };

  /** Node's arguments: options up to the entry point, or an eval script. */
  const nodeArguments = (args: readonly (Token | "spread")[], cwds: string[] | undefined, what: string): void => {
    let entryFound = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "spread" || "unknown" in arg || "execPath" in arg) {
        if (!entryFound) {
          result.unresolved.push(`${what} runs an entry point DiffCI cannot resolve (${arg === "spread" ? "spread arguments" : "unknown" in arg ? arg.unknown : "process.execPath"})`);
          return;
        }
        continue;
      }
      if (entryFound) {
        // `node --test a.test.ts b.test.ts`, a second script: an extra guess, never required.
        if ("repo" in arg ? SOURCE_EXTENSION.test(arg.repo) : SOURCE_EXTENSION.test(arg.text) && !arg.text.startsWith("-")) addPath(arg, cwds, false, what);
        continue;
      }
      if ("repo" in arg) {
        entryFound = !arg.repo.split("/").includes("node_modules");
        if (entryFound) addPath(arg, cwds, SOURCE_EXTENSION.test(arg.repo), what);
        continue;
      }
      const text = arg.text;
      const eq = text.indexOf("=");
      const flag = text.startsWith("-") && eq > 0 ? text.slice(0, eq) : text;
      if (EVAL_FLAGS.has(flag)) {
        evalScript(eq > 0 && text.startsWith("-") ? { text: text.slice(eq + 1) } : (args[i + 1] === "spread" ? undefined : args[i + 1] as Token | undefined), cwds, what);
        return;
      }
      if (text === "--") continue;
      if (text.startsWith("-")) {
        if (VALUE_FLAGS.has(text)) {
          const value = args[i + 1];
          if (value === undefined || value === "spread" || "unknown" in value) {
            // `--import <unknown>` preloads a module DiffCI cannot name: it may be source.
            if (text === "--import" || text === "--require" || text === "-r" || text === "--loader" || text === "--experimental-loader") {
              result.unresolved.push(`${what} preloads a module DiffCI cannot read`);
              return;
            }
          } else if (("text" in value && SOURCE_EXTENSION.test(value.text)) || "repo" in value) addPath(value as Token, cwds, false, what);
          i++;
        } else if (eq > 0 && (flag === "--import" || flag === "--require" || flag === "--loader") && SOURCE_EXTENSION.test(text.slice(eq + 1))) {
          addPath({ text: text.slice(eq + 1) }, cwds, false, what);
        }
        continue;
      }
      // A tool under node_modules (`node_modules/tsx/dist/cli.mjs src/x.ts`) runs the next positional.
      if (text.split("/").includes("node_modules")) continue;
      entryFound = true;
      addPath(arg, cwds, SOURCE_EXTENSION.test(text), what);
    }
  };

  /** The argument lists an array expression can be: `...(flag ? ["--require", x] : [])` gives two. */
  const arrayTokens = (input: ts.Expression | undefined, depth = 0): (Token | "spread")[][] | undefined => {
    if (!input) return [[]];
    const node = unwrap(input);
    if (depth > 4) return undefined;
    if (ts.isIdentifier(node)) {
      const initializer = constOf(node.text);
      return initializer ? arrayTokens(initializer, depth + 1) : undefined;
    }
    if (ts.isConditionalExpression(node)) {
      const yes = arrayTokens(node.whenTrue, depth + 1);
      const no = arrayTokens(node.whenFalse, depth + 1);
      return yes && no ? [...yes, ...no] : undefined;
    }
    if (!ts.isArrayLiteralExpression(node)) return undefined;
    let lists: (Token | "spread")[][] = [[]];
    for (const element of node.elements) {
      if (ts.isSpreadElement(element)) {
        const options = arrayTokens(element.expression, depth + 1);
        if (options && lists.length * options.length <= 16) {
          lists = lists.flatMap((list) => options.map((option) => [...list, ...option]));
          continue;
        }
        lists = lists.map((list) => [...list, "spread" as const]);
      } else {
        const value = token(element);
        lists = lists.map((list) => [...list, value]);
      }
    }
    return lists;
  };

  const commandTokens = (input: ts.Expression): Token[] | undefined => {
    const node = unwrap(input);
    const parts: (string | undefined)[] = [];
    const push = (expression: ts.Expression) => {
      const value = token(expression);
      if ("text" in value) parts.push(value.text);
      else if ("repo" in value) parts.push(`\0repo:${value.repo}\0`);
      else parts.push(undefined);
    };
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) parts.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      parts.push(node.head.text);
      for (const span of node.templateSpans) { push(span.expression); parts.push(span.literal.text); }
    } else {
      const value = token(node);
      if (!("text" in value)) return undefined;
      parts.push(value.text);
    }
    const joined = parts.map((part) => part ?? "\0unknown\0").join("");
    return joined.trim().split(/\s+/).map((word) => {
      const bare = word.replace(/^["']|["']$/g, "");
      if (bare.includes("\0unknown\0")) return { unknown: bare.replace(/\0unknown\0/g, "${...}") };
      const repo = /^\0repo:(.*)\0$/.exec(bare);
      if (repo) return { repo: repo[1]! };
      if (bare.includes("\0")) return { unknown: bare.replace(/\0/g, "") };
      return { text: bare };
    });
  };

  const isNodeProgram = (value: Token): boolean => "execPath" in value || ("text" in value && NODE_PROGRAMS.has(posix.basename(value.text).replace(/\.(?:exe|cmd)$/i, "")));

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;
      const [first, second, third] = node.arguments;
      const what = `${callee}(${first ? describe(first) : ""}${node.arguments.length > 1 ? ", ..." : ""})`;
      if (first && (callee === "fork" || callee === "execaNode")) {
        // fork(modulePath, args?, options?): the module is the entry point.
        const options = second && ts.isObjectLiteralExpression(unwrap(second)) ? second : third;
        const cwds = workingDirectories(options);
        const entry = token(first);
        if ("unknown" in entry || "execPath" in entry) result.unresolved.push(`${what} runs a module DiffCI cannot resolve`);
        else addPath(entry, cwds, "repo" in entry ? SOURCE_EXTENSION.test(entry.repo) : SOURCE_EXTENSION.test(entry.text), what);
      } else if (first && (callee === "spawn" || callee === "spawnSync" || callee === "execFile" || callee === "execFileSync" || callee === "execa" || callee === "execaSync")) {
        const program = token(first);
        const argsNode = second && !ts.isObjectLiteralExpression(unwrap(second)) ? second : undefined;
        const optionsNode = argsNode ? third : second;
        if (isNodeProgram(program)) {
          const lists = arrayTokens(argsNode);
          if (!lists) result.unresolved.push(`${what} passes arguments DiffCI cannot read`);
          else for (const args of lists) nodeArguments(args, workingDirectories(optionsNode), what);
        } else if ("text" in program && program.text === "npx") {
          for (const args of arrayTokens(argsNode) ?? []) {
            const tool = args[0];
            if (tool && tool !== "spread" && "text" in tool && NODE_PROGRAMS.has(tool.text)) nodeArguments(args.slice(1), workingDirectories(optionsNode), what);
          }
        } else if ("text" in program && /\s/.test(program.text.trim()) && second === undefined) {
          // spawn("node src/x.ts", { shell: true }) without arguments: a command line.
          const words = commandTokens(first);
          if (words?.[0] && isNodeProgram(words[0])) nodeArguments(words.slice(1), workingDirectories(undefined), what);
        }
      } else if (first && (callee === "exec" || callee === "execSync")) {
        const words = commandTokens(first);
        if (words?.length) {
          let rest: Token[] | undefined;
          if (isNodeProgram(words[0]!)) rest = words.slice(1);
          else if ("text" in words[0]! && words[0].text === "npx" && words[1] && "text" in words[1] && NODE_PROGRAMS.has(words[1].text)) rest = words.slice(2);
          if (rest) nodeArguments(rest, workingDirectories(second), what);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return result;
}
