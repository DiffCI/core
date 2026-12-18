import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { contribution, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Zig packages (DiffCI/core#456): `build.zig`, `build.zig.zon`, `zig build <step>` and `zig test <file>`.
 *
 * Static reading only; `zig` is never run. The selection unit is a test compilation declared in
 * build.zig (its root module), never a single `test` block: a change selects the tests whose root module
 * reaches the changed file through `@import`/`@embedFile`, and they run through a step that runs only
 * them, through `zig test <root>` when their module imports no named modules, or else through the
 * smallest declared step that runs them.
 *
 * build.zig is code, so only a fixed set of literal statements is read (`b.addModule`, `b.createModule`,
 * `b.addTest`, `b.addExecutable`/`addLibrary`, `addImport`, `b.addRunArtifact`, `b.step`, `dependOn`,
 * `b.dependency(...).module(...)` and the standard options). Any other statement, conditional, helper
 * function or computed value makes the package a blocker: the full suite runs. Changes to build.zig,
 * build.zig.zon and `.zigversion` are configuration changes (git-diff.ts CONFIG_PATTERNS), also a full run.
 * A Zig package that is not at the repository root (a Zig addon beside a JavaScript app) is not modelled:
 * a change that reaches its directory falls back, and the rest of the repository is planned without it.
 */

export interface ZigTestTarget {
  /** Package directory, "" for the repository root. */
  package: string;
  /** `zig build <step>` in the package. */
  step?: string;
  /** `zig test <file>` (repository-relative), for a root module that imports no named modules. */
  file?: string;
}

interface Token { kind: "ident" | "string" | "number" | "builtin" | "punct"; text: string; value?: string }

/** Zig tokens without comments. Undefined for text that is not tokenizable (an unterminated string). */
export function tokenizeZig(source: string): Token[] | undefined {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && source[i + 1] === "/") { while (i < n && source[i] !== "\n") i++; continue; }
    if (c === "\\" && source[i + 1] === "\\") {
      // A multiline string literal line: its text runs to the end of the line.
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? n : end;
      tokens.push({ kind: "string", text: source.slice(i, stop), value: undefined });
      i = stop;
      continue;
    }
    if (c === '"' || (c === "@" && source[i + 1] === '"')) {
      const start = i;
      i += c === "@" ? 2 : 1;
      let value = "";
      let plain = true;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\n") return undefined;
        if (source[i] === "\\") {
          const next = source[i + 1];
          if (next === "\\" || next === '"' || next === "'") value += next;
          else if (next === "n") value += "\n";
          else if (next === "t") value += "\t";
          else plain = false;
          i += 2;
          continue;
        }
        value += source[i];
        i++;
      }
      if (i >= n) return undefined;
      i++;
      tokens.push({ kind: c === "@" ? "ident" : "string", text: source.slice(start, i), value: plain ? value : undefined });
      continue;
    }
    if (c === "'") {
      const start = i++;
      while (i < n && source[i] !== "'") { if (source[i] === "\n") return undefined; i += source[i] === "\\" ? 2 : 1; }
      if (i >= n) return undefined;
      i++;
      tokens.push({ kind: "number", text: source.slice(start, i) });
      continue;
    }
    if (c === "@" && /[A-Za-z_]/.test(source[i + 1] ?? "")) {
      const start = i++;
      while (i < n && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      tokens.push({ kind: "builtin", text: source.slice(start, i) });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      const text = source.slice(start, i);
      tokens.push({ kind: "ident", text, value: text });
      continue;
    }
    if (/[0-9]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      // A fraction, but not a range (`0..3`).
      if (source[i] === "." && /[0-9]/.test(source[i + 1] ?? "")) { i++; while (i < n && /[A-Za-z0-9_]/.test(source[i]!)) i++; }
      tokens.push({ kind: "number", text: source.slice(start, i) });
      continue;
    }
    const three = source.slice(i, i + 3);
    const two = source.slice(i, i + 2);
    const op = three === "..." ? three : ["..", "=>", "==", "!=", "<=", ">=", "++", "**", "+=", "-=", "*=", "/=", "<<", ">>", "||", ".*", ".?"].includes(two) ? two : c;
    tokens.push({ kind: "punct", text: op });
    i += op.length;
  }
  return tokens;
}

/** The literal `@import` and `@embedFile` operands of a Zig file, and whether either has a computed one. */
export function zigFileReferences(source: string): { imports: string[]; embeds: string[]; computed: boolean } | undefined {
  const tokens = tokenizeZig(source);
  if (!tokens) return undefined;
  const imports: string[] = [];
  const embeds: string[] = [];
  let computed = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== "builtin" || (token.text !== "@import" && token.text !== "@embedFile")) continue;
    const literal = tokens[i + 1]?.text === "(" && tokens[i + 2]?.kind === "string" && tokens[i + 3]?.text === ")" ? tokens[i + 2]!.value : undefined;
    if (literal === undefined) { computed = true; continue; }
    (token.text === "@import" ? imports : embeds).push(literal);
  }
  return { imports, embeds, computed };
}

type Expr =
  | { t: "str"; v: string }
  | { t: "num" }
  | { t: "enum"; v: string }
  | { t: "init"; fields?: Map<string, Expr>; items?: Expr[] }
  | { t: "ref"; e: Expr }
  | { t: "chain"; base: string; ops: Array<{ member: string } | { call: Expr[] }> };

type Statement = { decl?: string; expr: Expr };

const KEYWORDS = new Set(["if", "else", "for", "while", "switch", "try", "catch", "orelse", "comptime", "inline", "return", "defer", "errdefer",
  "fn", "struct", "enum", "union", "and", "or", "break", "continue", "unreachable", "undefined", "pub", "var", "const", "usingnamespace", "asm", "noinline", "export", "extern"]);

class ParseError extends Error {}

class Parser {
  i = 0;
  constructor(readonly tokens: Token[]) {}
  peek(offset = 0): Token | undefined { return this.tokens[this.i + offset]; }
  next(): Token {
    const token = this.tokens[this.i++];
    if (!token) throw new ParseError("unexpected end of file");
    return token;
  }
  expect(text: string): void { const token = this.next(); if (token.text !== text) throw new ParseError(`expected ${text}, found ${token.text}`); }
  is(text: string, offset = 0): boolean { return this.peek(offset)?.text === text; }
  ident(): string {
    const token = this.next();
    if (token.kind !== "ident" || token.value === undefined || KEYWORDS.has(token.text)) throw new ParseError(`expected a name, found ${token.text}`);
    return token.value;
  }

  expr(): Expr {
    const token = this.peek();
    if (!token) throw new ParseError("unexpected end of file");
    if (token.text === "&") { this.i++; return { t: "ref", e: this.expr() }; }
    if (token.kind === "string") {
      this.i++;
      if (token.value === undefined) throw new ParseError("a string literal with escapes or several lines");
      return { t: "str", v: token.value };
    }
    if (token.kind === "number") { this.i++; return { t: "num" }; }
    if (token.text === ".") {
      this.i++;
      if (this.is("{")) return this.init();
      return { t: "enum", v: this.ident() };
    }
    if (token.kind === "ident") {
      const base = this.ident();
      const ops: Array<{ member: string } | { call: Expr[] }> = [];
      for (;;) {
        if (this.is(".") && this.peek(1)?.kind === "ident") { this.i++; ops.push({ member: this.ident() }); continue; }
        if (this.is("(")) {
          this.i++;
          const args: Expr[] = [];
          while (!this.is(")")) {
            args.push(this.expr());
            if (!this.is(")")) this.expect(",");
          }
          this.i++;
          ops.push({ call: args });
          continue;
        }
        break;
      }
      return { t: "chain", base, ops };
    }
    throw new ParseError(`unsupported expression at ${token.text}`);
  }

  /** `.{ .a = x, .b = y }` or `.{ x, y }`, the leading `.` already read. */
  init(): Expr {
    this.expect("{");
    if (this.is("}")) { this.i++; return { t: "init", fields: new Map() }; }
    if (this.is(".") && this.peek(1)?.kind === "ident" && this.is("=", 2)) {
      const fields = new Map<string, Expr>();
      while (!this.is("}")) {
        this.expect(".");
        const name = this.ident();
        this.expect("=");
        if (fields.has(name)) throw new ParseError(`field ${name} set twice`);
        fields.set(name, this.expr());
        if (!this.is("}")) this.expect(",");
      }
      this.i++;
      return { t: "init", fields };
    }
    const items: Expr[] = [];
    while (!this.is("}")) {
      items.push(this.expr());
      if (!this.is("}")) this.expect(",");
    }
    this.i++;
    return { t: "init", items };
  }
}

/** The fields of a build.zig.zon manifest's `.dependencies`. */
export function parseZon(source: string): { dependencies: Map<string, { path?: string; url?: string }> } | string {
  const tokens = tokenizeZig(source);
  if (!tokens) return "build.zig.zon could not be read";
  try {
    const parser = new Parser(tokens);
    parser.expect(".");
    const root = parser.init();
    if (parser.peek()) return "build.zig.zon has text after its manifest";
    if (root.t !== "init" || !root.fields) return "build.zig.zon is not a struct literal";
    const dependencies = new Map<string, { path?: string; url?: string }>();
    const declared = root.fields.get("dependencies");
    if (declared === undefined) return { dependencies };
    if (declared.t !== "init" || !declared.fields) return "build.zig.zon dependencies are not a struct literal";
    for (const [name, value] of declared.fields) {
      if (value.t !== "init" || !value.fields) return `build.zig.zon dependency ${name} is not a struct literal`;
      const path = value.fields.get("path");
      const url = value.fields.get("url");
      if ((path && path.t !== "str") || (url && url.t !== "str") || (!path === !url)) return `build.zig.zon dependency ${name} needs exactly one literal path or url`;
      dependencies.set(name, { path: path?.t === "str" ? path.v : undefined, url: url?.t === "str" ? url.v : undefined });
    }
    return { dependencies };
  } catch (error) {
    return `build.zig.zon could not be read: ${(error as Error).message}`;
  }
}

interface ZigModule { id: number; pkg: string; root?: string; imports: Map<string, ZigModule>; external: boolean; fixedOptimize: boolean }
interface ZigArtifact { kind: "test" | "build"; module: ZigModule }
interface ZigStep { name: string; runs: ZigArtifact[]; steps: ZigStep[] }
interface ZigPackage { dir: string; modules: ZigModule[]; public: Map<string, ZigModule>; tests: ZigArtifact[]; steps: ZigStep[] }

type Value =
  | { t: "b" } | { t: "graph" } | { t: "opt" } | { t: "none" }
  | { t: "module"; m: ZigModule }
  | { t: "artifact"; a: ZigArtifact }
  | { t: "run"; a: ZigArtifact }
  | { t: "artifactStep" } | { t: "runStep"; a: ZigArtifact }
  | { t: "step"; s: ZigStep }
  | { t: "dependency"; pkg?: ZigPackage };

class BuildError extends Error {}

interface Analysis {
  repoPath: string;
  files: ReadonlySet<string>;
  packages: Map<string, ZigPackage | string>;
  nextModule: number;
}

const under = (dir: string, path: string) => !dir || path === dir || path.startsWith(`${dir}/`);
const join = (dir: string, path: string) => posix.normalize(dir ? `${dir}/${path}` : path);
const inside = (path: string) => path !== "." && path !== ".." && !path.startsWith("../") && !path.startsWith("/") && !/^[A-Za-z]:/.test(path);

/** Reads one package's build.zig (and build.zig.zon); a string is the reason it cannot be modelled. */
function readPackage(analysis: Analysis, dir: string): ZigPackage | string {
  const known = analysis.packages.get(dir);
  if (known !== undefined) return known;
  analysis.packages.set(dir, `Zig package ${dir || "."} depends on itself`);
  const result = analyzeBuild(analysis, dir);
  analysis.packages.set(dir, result);
  return result;
}

function analyzeBuild(analysis: Analysis, dir: string): ZigPackage | string {
  const buildFile = dir ? `${dir}/build.zig` : "build.zig";
  const label = `Zig ${buildFile}`;
  let source: string;
  try { source = readFileSync(`${analysis.repoPath}/${buildFile}`, "utf8"); } catch { return `${label} could not be read`; }
  const zonFile = dir ? `${dir}/build.zig.zon` : "build.zig.zon";
  let dependencies = new Map<string, { path?: string; url?: string }>();
  if (analysis.files.has(zonFile)) {
    let zon: string;
    try { zon = readFileSync(`${analysis.repoPath}/${zonFile}`, "utf8"); } catch { return `Zig ${zonFile} could not be read`; }
    const parsed = parseZon(zon);
    if (typeof parsed === "string") return `Zig ${zonFile}: ${parsed}`;
    dependencies = parsed.dependencies;
  }
  const tokens = tokenizeZig(source);
  if (!tokens) return `${label} could not be read`;
  const pkg: ZigPackage = { dir, modules: [], public: new Map(), tests: [], steps: [] };
  const install: ZigStep = { name: "install", runs: [], steps: [] };
  pkg.steps.push(install);
  const parser = new Parser(tokens);
  const env = new Map<string, Value>();
  try {
    let body: Statement[] | undefined;
    while (parser.peek()) {
      // `const std = @import("std");` and `const builtin = @import("builtin");` are the only other declarations.
      if (parser.is("const") && parser.peek(1)?.kind === "ident" && parser.is("=", 2) && parser.peek(3)?.text === "@import"
        && parser.is("(", 4) && ["std", "builtin"].includes(parser.peek(5)?.value ?? "") && parser.is(")", 6) && parser.is(";", 7)) {
        env.set(parser.peek(1)!.text, { t: "none" });
        parser.i += 8;
        continue;
      }
      if (body === undefined && parser.is("pub") && parser.is("fn", 1) && parser.peek(2)?.text === "build" && parser.is("(", 3)) {
        parser.i += 4;
        const builder = parser.ident();
        parser.expect(":");
        parser.expect("*");
        parser.expect("std");
        parser.expect(".");
        if (parser.next().text !== "Build") throw new ParseError("build() takes a *std.Build");
        parser.expect(")");
        if (parser.is("!")) parser.i++;
        if (parser.next().text !== "void") throw new ParseError("build() returns void");
        parser.expect("{");
        env.set(builder, { t: "b" });
        body = [];
        while (!parser.is("}")) body.push(...statement(parser));
        parser.i++;
        continue;
      }
      throw new ParseError(`unsupported top-level declaration at ${parser.peek()!.text}`);
    }
    if (!body) throw new ParseError("no pub fn build(b: *std.Build) void");
    for (const stmt of body) {
      const value = evaluate(stmt.expr);
      if (stmt.decl !== undefined) {
        if (env.has(stmt.decl)) throw new BuildError(`${stmt.decl} is declared twice`);
        env.set(stmt.decl, value);
      }
    }
  } catch (error) {
    if (error instanceof ParseError || error instanceof BuildError) return `${label}: ${error.message}`;
    throw error;
  }
  return pkg;

  function statement(p: Parser): Statement[] {
    // `if (b.args) |args| { run.addArgs(args); }`: forwards `zig build run -- args`; tests are unaffected.
    if (p.is("if") && p.is("(", 1) && p.is(".", 3) && p.peek(4)?.text === "args" && p.is(")", 5) && p.is("|", 6) && p.is("|", 8) && p.is("{", 9)
      && p.is(".", 11) && p.peek(12)?.text === "addArgs" && p.is("(", 13) && p.peek(14)?.text === p.peek(7)?.text && p.is(")", 15) && p.is(";", 16) && p.is("}", 17)) {
      p.i += 18;
      return [];
    }
    if (p.is("const") || p.is("var")) {
      p.i++;
      const decl = p.ident();
      p.expect("=");
      const expr = p.expr();
      p.expect(";");
      return [{ decl, expr }];
    }
    if (p.peek()?.text === "_" && p.is("=", 1)) {
      p.i += 2;
      const expr = p.expr();
      p.expect(";");
      return [{ expr }];
    }
    const expr = p.expr();
    if (!p.is(";")) throw new ParseError(`unsupported statement at ${p.peek()?.text ?? "end of file"}`);
    p.i++;
    return [{ expr }];
  }

  function reject(message: string): never { throw new BuildError(message); }

  function evaluate(expr: Expr): Value {
    if (expr.t === "ref") return evaluate(expr.e);
    if (expr.t !== "chain") reject("unsupported value");
    if (expr.base === "_") reject("unsupported value");
    let value = env.get(expr.base) ?? reject(`unknown name ${expr.base}`);
    const ops = expr.ops;
    for (let k = 0; k < ops.length; k++) {
      const op = ops[k]!;
      if (!("member" in op)) reject("unsupported call");
      const nextOp = ops[k + 1];
      const args = nextOp && "call" in nextOp ? nextOp.call : undefined;
      if (args) k++;
      value = apply(value, op.member, args);
    }
    return value;
  }

  function str(expr: Expr | undefined): string { return expr?.t === "str" ? expr.v : reject("expected a string literal"); }

  function emptyOptions(expr: Expr | undefined): void { if (expr?.t !== "init" || (expr.fields?.size ?? 0) > 0 || expr.items?.length) reject("standard options with arguments"); }

  function path(expr: Expr | undefined): string {
    if (expr?.t !== "chain" || expr.ops.length !== 2 || !("member" in expr.ops[0]!) || expr.ops[0].member !== "path" || env.get(expr.base)?.t !== "b") reject("a source path that is not b.path(\"...\")");
    const call = expr.ops[1]!;
    if (!("call" in call) || call.call.length !== 1) reject("a source path that is not b.path(\"...\")");
    const relative = str(call.call[0]);
    const file = join(dir, relative);
    if (!inside(file) || !under(dir, file) || relative.includes("\\")) reject(`b.path("${relative}") leaves the package`);
    if (!analysis.files.has(file)) reject(`b.path("${relative}") names no file in the repository`);
    return file;
  }

  function module(fields: Map<string, Expr>, allowed: string[]): ZigModule {
    const m: ZigModule = { id: analysis.nextModule++, pkg: dir, imports: new Map(), external: false, fixedOptimize: false };
    for (const [name, value] of fields) {
      if (!allowed.includes(name)) reject(`unsupported option .${name}`);
      if (name === "root_source_file") m.root = path(value);
      else if (name === "target") { if (evaluate(value).t !== "opt") reject("a computed .target"); }
      else if (name === "optimize") {
        if (value.t === "enum") m.fixedOptimize = true;
        else if (evaluate(value).t !== "opt") reject("a computed .optimize");
      } else if (name === "imports") {
        const items = value.t === "ref" && value.e.t === "init" ? value.e.items ?? (value.e.fields?.size === 0 ? [] : undefined) : undefined;
        if (!items) reject("computed .imports");
        for (const item of items) {
          if (item.t !== "init" || !item.fields || item.fields.size !== 2) reject("an import that is not .{ .name = \"...\", .module = ... }");
          const imported = evaluate(item.fields.get("module") ?? reject("an import without .module"));
          if (imported.t !== "module") reject("an import that is not a module");
          addImport(m, str(item.fields.get("name")), imported.m);
        }
      }
    }
    pkg.modules.push(m);
    return m;
  }

  function addImport(m: ZigModule, name: string, imported: ZigModule): void {
    if (m.imports.has(name) && m.imports.get(name) !== imported) reject(`import ${name} is declared twice`);
    m.imports.set(name, imported);
  }

  function fieldsOf(args: Expr[] | undefined, count: number, index: number): Map<string, Expr> {
    if (!args || args.length !== count) reject("unexpected arguments");
    const options = args[index];
    if (options?.t !== "init" || !options.fields) reject("options that are not a struct literal");
    return options.fields;
  }

  function artifact(kind: ZigArtifact["kind"], args: Expr[] | undefined): Value {
    const fields = fieldsOf(args, 1, 0);
    const rootModule = fields.get("root_module");
    const name = fields.get("name");
    if (name !== undefined) str(name);
    let m: ZigModule;
    if (rootModule) {
      if (fields.has("root_source_file") || fields.has("target") || fields.has("optimize")) reject("both .root_module and module options");
      const value = evaluate(rootModule);
      if (value.t !== "module" || value.m.external) reject("a .root_module that is not a module of this package");
      m = value.m;
      for (const key of fields.keys()) if (!["root_module", "name", ...(kind === "build" ? ["linkage"] : [])].includes(key)) reject(`unsupported option .${key}`);
      if (kind === "build" && fields.has("linkage") && fields.get("linkage")!.t !== "enum") reject("a computed .linkage");
    } else {
      const own = new Map(fields);
      own.delete("name");
      if (kind === "build" && own.has("linkage")) { if (own.get("linkage")!.t !== "enum") reject("a computed .linkage"); own.delete("linkage"); }
      if (!own.has("root_source_file")) reject("an artifact without a root source file");
      m = module(own, ["root_source_file", "target", "optimize"]);
    }
    const a: ZigArtifact = { kind, module: m };
    if (kind === "test") pkg.tests.push(a);
    return { t: "artifact", a };
  }

  function apply(value: Value, member: string, args: Expr[] | undefined): Value {
    switch (value.t) {
      case "b": {
        if (member === "graph" && !args) return { t: "graph" };
        if (member === "host" && !args) return { t: "opt" };
        if (member === "default_step" && !args) return { t: "step", s: install };
        if (!args) reject(`unsupported b.${member}`);
        switch (member) {
          case "standardTargetOptions": case "standardOptimizeOption":
            if (args.length !== 1) reject("unexpected arguments");
            emptyOptions(args[0]);
            return { t: "opt" };
          case "addModule": {
            const name = str(args[0]);
            if (pkg.public.has(name)) reject(`module ${name} is added twice`);
            const m = module(fieldsOf(args, 2, 1), ["root_source_file", "target", "optimize", "imports"]);
            if (!m.root) reject(`module ${name} has no root source file`);
            pkg.public.set(name, m);
            return { t: "module", m };
          }
          case "createModule": {
            const m = module(fieldsOf(args, 1, 0), ["root_source_file", "target", "optimize", "imports"]);
            if (!m.root) reject("a module without a root source file");
            return { t: "module", m };
          }
          case "addTest": return artifact("test", args);
          case "addExecutable": case "addLibrary": case "addStaticLibrary": case "addSharedLibrary": case "addObject": return artifact("build", args);
          case "addRunArtifact": {
            if (args.length !== 1) reject("unexpected arguments");
            const target = evaluate(args[0]!);
            if (target.t !== "artifact") reject("b.addRunArtifact of something other than an artifact");
            return { t: "run", a: target.a };
          }
          case "installArtifact": {
            if (args.length !== 1 || evaluate(args[0]!).t !== "artifact") reject("b.installArtifact of something other than an artifact");
            return { t: "none" };
          }
          case "getInstallStep":
            if (args.length) reject("unexpected arguments");
            return { t: "step", s: install };
          case "step": {
            if (args.length !== 2) reject("unexpected arguments");
            const name = str(args[0]);
            str(args[1]);
            if (pkg.steps.some(step => step.name === name)) reject(`step ${name} is declared twice`);
            const s: ZigStep = { name, runs: [], steps: [] };
            pkg.steps.push(s);
            return { t: "step", s };
          }
          case "dependency": {
            const name = str(args[0]);
            const options = fieldsOf(args, 2, 1);
            for (const [key, option] of options) {
              if (!["target", "optimize"].includes(key) || evaluate(option).t !== "opt") reject(`dependency ${name} with option .${key}`);
            }
            const declared = dependencies.get(name) ?? reject(`dependency ${name} is not declared in build.zig.zon`);
            if (declared.url !== undefined) return { t: "dependency" };
            const target = join(dir, declared.path!);
            if (!inside(target) && target !== ".") reject(`dependency ${name} lies outside the repository`);
            const local = target === "." ? "" : target;
            if (!analysis.files.has(local ? `${local}/build.zig` : "build.zig")) reject(`dependency ${name} has no build.zig`);
            const loaded = readPackage(analysis, local);
            if (typeof loaded === "string") reject(`dependency ${name}: ${loaded}`);
            return { t: "dependency", pkg: loaded };
          }
        }
        return reject(`unsupported b.${member}`);
      }
      case "graph":
        if (member === "host" && !args) return { t: "opt" };
        return reject(`unsupported b.graph.${member}`);
      case "module":
        if (member === "addImport" && args?.length === 2) {
          if (value.m.external) reject("addImport on a dependency's module");
          const imported = evaluate(args[1]!);
          if (imported.t !== "module") reject("addImport of something other than a module");
          addImport(value.m, str(args[0]), imported.m);
          return { t: "none" };
        }
        return reject(`unsupported module call ${member}`);
      case "artifact":
        if (member === "root_module" && !args) return { t: "module", m: value.a.module };
        if (member === "step" && !args) return { t: "artifactStep" };
        return reject(`unsupported artifact call ${member}`);
      case "run":
        if (member === "step" && !args) return { t: "runStep", a: value.a };
        return reject(`unsupported run call ${member}`);
      case "runStep": case "artifactStep":
        // `run.step.dependOn(b.getInstallStep())`: what runs before the artifact does not change its tests.
        if (member === "dependOn" && args?.length === 1 && evaluate(args[0]!).t === "step") return { t: "none" };
        return reject(`unsupported step call ${member}`);
      case "step":
        if (member === "dependOn" && args?.length === 1) {
          const dependency = evaluate(args[0]!);
          if (dependency.t === "runStep") value.s.runs.push(dependency.a);
          else if (dependency.t === "step") value.s.steps.push(dependency.s);
          else if (dependency.t !== "artifactStep") reject("dependOn of something other than a step");
          return { t: "none" };
        }
        return reject(`unsupported step call ${member}`);
      case "dependency":
        if (member === "module" && args?.length === 1) {
          const name = str(args[0]);
          if (!value.pkg) return { t: "module", m: { id: analysis.nextModule++, pkg: dir, imports: new Map(), external: true, fixedOptimize: false } };
          return { t: "module", m: value.pkg.public.get(name) ?? reject(`dependency module ${name} is not added by its build.zig`) };
        }
        return reject(`unsupported dependency call ${member}`);
    }
    return reject(`unsupported call ${member}`);
  }
}

const IGNORED_DIRECTORY = /(?:^|\/)(?:\.zig-cache|zig-cache|zig-out)\//;
const OTHER_LANGUAGE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|go|py|rs|java|kt|cs)$/;

export const zigAdapter: RepositoryAdapter = {
  id: "zig", version: "1", kind: "language",
  detect: ({ files }) => files.some(file => (file === "build.zig" || file.endsWith("/build.zig")) && !IGNORED_DIRECTORY.test(file)),
  analyze(context): AdapterContribution {
    const result = contribution(this);
    const files = context.files.filter(file => !IGNORED_DIRECTORY.test(file));
    const buildDirs = files.filter(file => file === "build.zig" || file.endsWith("/build.zig")).map(file => posix.dirname(file) === "." ? "" : posix.dirname(file)).sort();
    if (!buildDirs.includes("")) {
      // A Zig addon or tool beside code in another language (#456): not modelled. A change that reaches its
      // directory falls back; the rest of the repository is planned as if it were absent.
      const roots = buildDirs.filter(dir => !buildDirs.some(other => other !== dir && dir.startsWith(`${other}/`)));
      const reason = "Zig packages without a root build.zig are not modelled; a change that reaches one requires full validation";
      return { ...result, confinedOnly: true, directoryBlockers: roots.map(directory => ({ directory, reason })) };
    }
    const analysis: Analysis = { repoPath: context.repoPath, files: new Set(files), packages: new Map(), nextModule: 0 };
    const root = readPackage(analysis, "");
    if (typeof root === "string") { result.blockers.push(`Zig build is not statically readable; full validation required: ${root}`); return result; }
    const packages = [...analysis.packages.values()].filter((pkg): pkg is ZigPackage => typeof pkg !== "string");
    // A build.zig that is not the root package or one of its local path dependencies (an example or a
    // fixture package) is built by something DiffCI does not read.
    const reason = "Zig package outside the root build's local dependencies is not modelled; a change that reaches it requires full validation";
    for (const dir of buildDirs) {
      if (!analysis.packages.has(dir)) result.directoryBlockers = [...(result.directoryBlockers ?? []), { directory: dir, reason }];
    }
    if (files.some(file => OTHER_LANGUAGE.test(file))) result.blockers.push("Mixed Zig/language repositories require explicit cross-language dependencies; full validation required");

    // Each module's files: its root and every file its relative imports reach.
    const references = new Map<string, NonNullable<ReturnType<typeof zigFileReferences>> | undefined>();
    const referencesOf = (file: string) => {
      if (!references.has(file)) {
        let text: string | undefined;
        try { text = readFileSync(`${context.repoPath}/${file}`, "utf8"); } catch { text = undefined; }
        references.set(file, text === undefined ? undefined : zigFileReferences(text));
      }
      return references.get(file);
    };
    const sources = new Set<string>();
    const assets = new Set<string>();
    const edges = new Set<string>();
    const edge = (from: string, to: string, kind: "import" | "asset") => {
      const key = `${from}|${to}|${kind}`;
      if (edges.has(key)) return;
      edges.add(key);
      result.edges.push({ from, to, kind });
    };
    for (const pkg of packages) {
      for (const m of pkg.modules) {
        if (m.external || !m.root) continue;
        const queue = [m.root];
        const seen = new Set<string>();
        while (queue.length) {
          const file = queue.pop()!;
          if (seen.has(file)) continue;
          seen.add(file);
          if (file.endsWith(".zon")) { assets.add(file); continue; }
          sources.add(file);
          const refs = referencesOf(file);
          if (!refs) { result.blockers.push(`Zig ${file} could not be read; full validation required`); continue; }
          if (refs.computed) result.blockers.push(`Zig ${file}: an @import or @embedFile without a literal path requires full validation`);
          for (const spec of refs.imports) {
            if (spec === "std" || spec === "builtin" || spec === "root") continue;
            if (/\.(?:zig|zon)$/.test(spec)) {
              const target = join(posix.dirname(file), spec);
              if (!inside(target) || !analysis.files.has(target)) { result.blockers.push(`Zig ${file}: @import("${spec}") names no file in the repository; full validation required`); continue; }
              edge(file, target, target.endsWith(".zon") ? "asset" : "import");
              queue.push(target);
              continue;
            }
            const imported = m.imports.get(spec);
            if (!imported) { result.blockers.push(`Zig ${file}: @import("${spec}") names no module its build declares; full validation required`); continue; }
            if (!imported.external && imported.root) edge(file, imported.root, "import");
          }
          for (const spec of refs.embeds) {
            const target = join(posix.dirname(file), spec);
            if (!inside(target) || !analysis.files.has(target)) { result.blockers.push(`Zig ${file}: @embedFile("${spec}") names no file in the repository; full validation required`); continue; }
            assets.add(target);
            edge(file, target, "asset");
          }
        }
      }
    }
    result.sourcePaths.push(...[...sources].sort());
    result.assetPaths.push(...[...assets].filter(file => !sources.has(file)).sort());

    // Test compilations a declared step runs, and the narrowest command that runs each.
    const targets: Record<string, ZigTestTarget[]> = {};
    for (const pkg of packages) {
      const testsOf = new Map<ZigStep, Set<ZigArtifact>>();
      const collect = (step: ZigStep, trail: Set<ZigStep>): Set<ZigArtifact> => {
        const known = testsOf.get(step);
        if (known) return known;
        const tests = new Set(step.runs.filter(a => a.kind === "test"));
        if (!trail.has(step)) {
          trail.add(step);
          for (const child of step.steps) for (const test of collect(child, trail)) tests.add(test);
          trail.delete(step);
        }
        testsOf.set(step, tests);
        return tests;
      };
      for (const step of pkg.steps) collect(step, new Set());
      for (const test of pkg.tests) {
        const rootFile = test.module.root;
        if (!rootFile) continue;
        const steps = pkg.steps.filter(step => testsOf.get(step)!.has(test))
          .sort((a, b) => testsOf.get(a)!.size - testsOf.get(b)!.size || a.name.localeCompare(b.name));
        if (!steps.length) continue;
        const own = steps.find(step => testsOf.get(step)!.size === 1);
        const target: ZigTestTarget = own ? { package: pkg.dir, step: own.name }
          : !test.module.imports.size && !test.module.fixedOptimize ? { package: pkg.dir, file: rootFile }
            : { package: pkg.dir, step: steps[0]!.name };
        const list = targets[rootFile] ??= [];
        if (!list.some(existing => existing.package === target.package && existing.step === target.step && existing.file === target.file)) list.push(target);
        if (!result.testFiles.includes(rootFile)) {
          result.testFiles.push(rootFile);
          result.testPackages[rootFile] = pkg.dir || ".";
        }
      }
    }
    result.testFiles.sort();
    result.zigTestTargets = targets;
    if (!result.sourcePaths.length) result.blockers.push("Zig analysis found no module sources in build.zig; full validation required");
    result.blockers = [...new Set(result.blockers)];
    return result;
  },
};
