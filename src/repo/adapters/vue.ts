import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
import { readStyleImports, resolveStyleImport } from "../style-imports.js";
const loadCompiler = createRequire(import.meta.url);
let previousSession: object | undefined;
const compilerConfigs = new Set<string>();

/** Only direct imports registered in a literal component options object are provable. */
function registeredComponents(source: string): Set<string> {
  const file = ts.createSourceFile("component.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = new Set<string>();
  const factories = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const clause = statement.importClause;
    if (clause?.name) imports.add(clause.name.text);
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const binding of clause.namedBindings.elements) {
        if (binding.isTypeOnly) continue;
        imports.add(binding.name.text);
        if (ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === "vue" && (binding.propertyName ?? binding.name).text === "defineComponent") factories.add(binding.name.text);
      }
    }
  }
  const names = new Set<string>();
  const exp = file.statements.find(ts.isExportAssignment);
  if (!exp || exp.isExportEquals) return names;
  let value = exp.expression;
  if (ts.isCallExpression(value) && ts.isIdentifier(value.expression) && factories.has(value.expression.text) && value.arguments.length === 1) value = value.arguments[0];
  if (!ts.isObjectLiteralExpression(value) || value.properties.some(p => ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)))) return names;
  const registrations = value.properties.filter(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === "components");
  if (registrations.length !== 1 || !ts.isPropertyAssignment(registrations[0]) || !ts.isObjectLiteralExpression(registrations[0].initializer)) return names;
  for (const property of registrations[0].initializer.properties) {
    if (ts.isShorthandPropertyAssignment(property) && imports.has(property.name.text)) names.add(property.name.text);
    else if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && ts.isIdentifier(property.initializer) && imports.has(property.initializer.text)) names.add(property.name.text);
    else return new Set();
  }
  return new Set([...names].flatMap(name => [name, name.replace(/\B([A-Z])/g, "-$1").toLowerCase()]));
}
import { contribution, type RepositoryAdapter } from "./types.js";

/** Explicit Vue SFC imports. Runtime component registries and preprocessors require full CI. */
/**
 * The nested package a Nuxt app's parent-relative paths stay inside, or undefined when one leaves every
 * nested package. "" means the app needs no parent path (its own directory is the scope). The package is
 * the nearest directory at or above the app with a package.json that contains every target; the repository root
 * never counts, since a root scope is no confinement at all.
 */
function nuxtOwningPackage(repoPath: string, appDirectory: string, parentPaths: readonly string[]): string | undefined {
  if (parentPaths.length === 0) return "";
  const targets = parentPaths.map((path) => posix.normalize(posix.join(appDirectory, path)));
  if (targets.some((target) => target === ".." || target.startsWith("../") || target === "." || target === "")) return undefined;
  const contains = (directory: string, path: string) => path === directory || path.startsWith(`${directory}/`);
  // The app's own package (Scalar's playground has one) is passed over when a target leaves it.
  for (let directory = appDirectory; directory !== "." && directory !== ""; directory = posix.dirname(directory)) {
    if (existsSync(join(repoPath, directory, "package.json")) && targets.every((target) => contains(directory, target))) return directory;
  }
  return undefined;
}

export const vueAdapter: RepositoryAdapter = {
  id: "vue", version: "8", kind: "framework",
  detect: ({ files }) => files.some((file) => file.endsWith(".vue")),
  analyze(context) {
    const phasesMs: Record<string, number> = {};
    const counts: Record<string, number> = { components: 0, typeReads: 0, registrationScans: 0 };
    const measure = <T>(name: string, work: () => T): T => {
      const start = performance.now();
      try { return work(); } finally { phasesMs[name] = (phasesMs[name] ?? 0) + performance.now() - start; }
    };
    // Go and scoped TS-only packages do not need to initialize Vue's compiler/Babel
    // dependency tree. Keep the same synchronous adapter contract, loading it on use.
    const { compileScript, compileTemplate, invalidateTypeCache, parse, registerTS } = measure("compilerLoad", () => loadCompiler("@vue/compiler-sfc")) as typeof import("@vue/compiler-sfc");
    registerTS(() => ts);
    const session = context.vueAnalysisSession ?? {};
    if (session !== previousSession) {
      for (const file of compilerConfigs) invalidateTypeCache(file);
      compilerConfigs.clear();
      previousSession = session;
    }
    const recordRead = (file: string) => {
      if (file.endsWith(".json")) compilerConfigs.add(file);
      context.recordVueRead?.(file);
    };
    const result = contribution(this);
    result.performance = { phasesMs, counts };
    const dependencies = [...context.profile.packageJson.dependencies, ...context.profile.packageJson.devDependencies];
    const nuxtGlobal = "Nuxt implicit routes and auto-imports require a dedicated framework adapter";
    const nuxtConfigs = context.files.filter((file) => /(?:^|\/)nuxt\.config\.[^/]+$/.test(file));
    if (dependencies.includes("nuxt")) result.blockers.push(nuxtGlobal);
    for (const config of nuxtConfigs) {
      // A nested Nuxt app resolves its implicit routes and auto-imports inside its own directory unless its
      // configuration reaches other directories: layers, a moved root, a parent-relative path, or a path
      // computed at load time. Those stay global. An alias or srcDir inside the app needs none of these.
      let text = "";
      try { text = readFileSync(join(context.repoPath, config), "utf8"); } catch { text = "extends"; }
      // A parent-relative string literal (`modules: ['../src/module']`, Scalar's integrations/nuxt
      // playground: #377) is confined too when every such path stays inside one nested package that also
      // holds the app: the blocker then covers that whole package instead of the app directory alone.
      const parentPaths = [...text.matchAll(/(["'`])(\.\.\/[^"'`\s$]*)\1/g)].map((match) => match[2]!);
      const rest = parentPaths.length ? text.replace(/(["'`])\.\.\/[^"'`\s$]*\1/g, "''") : text;
      const owner = config.includes("/") ? nuxtOwningPackage(context.repoPath, posix.dirname(config), parentPaths) : undefined;
      const confined = owner !== undefined && !/\b(?:extends|layers|rootDir|workspaceDir)\b|\.\.[\\/]|__dirname|__filename|import\.meta|process\.cwd|\bresolve\s*\(|\bjoin\s*\(/.test(rest);
      if (!confined) { if (!result.blockers.includes(nuxtGlobal)) result.blockers.push(nuxtGlobal); continue; }
      const reason = `${nuxtGlobal}: ${config}`;
      result.blockers.push(reason);
      // The blocker's scope is the package holding `path`: the app's own, or the package its parent paths stay in.
      (result.subjectBlockers ??= []).push({ path: owner ? `${owner}/package.json` : config, reason });
    }
    const repositoryFiles = new Set(context.files);
    for (const path of context.vueComponentPaths ?? context.files.filter((file) => file.endsWith(".vue"))) {
      counts.components++;
      result.sourcePaths.push(path);
      const block = (reason: string) => {
        const message = `Vue ${path}: ${reason}`;
        result.blockers.push(message);
        (result.fileBlockers ??= []).push({ path, reason: message });
      };
      const typeDependencies = new Set<string>();
      const recordTypeDependency = (file: string) => {
        recordRead(file);
        const dependency = relative(context.repoPath, resolve(file)).replace(/\\/g, "/");
        if (dependency === ".." || dependency.startsWith("../") || isAbsolute(dependency)) throw new Error("Vue type dependency escapes repository");
        typeDependencies.add(dependency);
      };
      try {
        const raw = measure("sourceRead", () => readFileSync(join(context.repoPath, path), "utf8"));
        // compiler-sfc discards an empty script block then reports a missing block.
        // Recognize only this exact dependency-free SFC shape, not arbitrary parse errors.
        if (/^\s*<script(?:\s+setup)?(?:\s+lang=["'](?:ts|js)["'])?\s*>\s*<\/script>\s*$/.test(raw)) {
          result.virtualSources.push({ path, source: "export default {};" });
          continue;
        }
        // Dependency extraction uses code, bindings and errors, never source maps.
        const { descriptor, errors } = measure("sfcParse", () => parse(raw, { filename: join(context.repoPath, path), sourceMap: false }));
        if (errors.length) block("component parse failed");
        if (descriptor.customBlocks.length) block("custom blocks require a framework plugin");
        const blocks = [descriptor.script, descriptor.scriptSetup, descriptor.template, ...descriptor.styles].filter((b) => b !== null);
        for (const b of blocks) {
          if (b.src) block("external SFC blocks are not yet modeled");
          // A `<style>` block's Sass, Less or Stylus cannot change what a unit test imports unless it
          // pulls in other files; those are followed below (#479). Script and template preprocessors
          // (pug, coffee, tsx) still change the code itself.
          const styleLanguages = ["css", "scss", "sass", "less", "stylus", "styl"];
          const isStyle = descriptor.styles.includes(b as (typeof descriptor.styles)[number]);
          if (b.lang && !["js", "ts", "jsx", "tsx", "html", ...(isStyle ? styleLanguages : ["css"])].includes(b.lang)) block(`unsupported preprocessor ${b.lang}`);
        }
        const script = descriptor.script || descriptor.scriptSetup
          ? measure("scriptCompile", () => compileScript(descriptor, { id: path, sourceMap: false, fs: {
            fileExists(file) { recordRead(file); return ts.sys.fileExists(file); },
            readFile(file) {
              recordRead(file);
              recordTypeDependency(file);
              counts.typeReads++;
              return readFileSync(file, "utf8");
            },
          } })) : undefined;
        for (const dependency of script?.deps ?? []) recordTypeDependency(dependency);
        // Imported macro types affect generated runtime props. Retain the files read
        // by the compiler even when the generated script erases their imports.
        for (const dependency of typeDependencies) {
          if (/\.[cm]?[jt]sx?$/.test(dependency)) result.sourcePaths.push(dependency);
          else result.assetPaths.push(dependency);
          result.edges.push({ from: path, to: dependency, kind: "asset" });
        }
        let source = script?.content ?? "";
        if (/\bimport\.meta\.glob(?:Eager)?\s*\(/.test(source)) block("glob imports require bundler dependency expansion");
        if (descriptor.template && !descriptor.template.src && !descriptor.template.lang) {
          const templateBlock = descriptor.template;
          const template = measure("templateCompile", () => compileTemplate({
            source: templateBlock.content, filename: path, id: path,
            compilerOptions: { bindingMetadata: script?.bindings, sourceMap: false },
          }));
          if (template.errors.length) block("template compilation failed");
          // These calls represent dependencies supplied at runtime, outside the import graph.
          const componentCalls = [...template.code.matchAll(/\b_resolveComponent\s*\(\s*(["'])(.*?)\1/g)];
          // Script-setup bindings and native-only templates have no runtime
          // component calls, so an Options API registration scan cannot help.
          const registrations = componentCalls.length ? measure("registrationScan", () => { counts.registrationScans++; return registeredComponents(source); }) : new Set<string>();
          const unresolved = componentCalls.some(match => !registrations.has(match[2]));
          if (unresolved || /\b_resolve(?:DynamicComponent|Directive)\s*\(/.test(template.code)) block("runtime component/directive resolution requires full validation");
          source += `\n${template.code}`;
        } else if (descriptor.template) block("external or preprocessed template requires full validation");
        for (const style of descriptor.styles) {
          // CSS imports/URLs may be rewritten by arbitrary bundler plugins. Do not guess.
          if (/url\s*\(/i.test(style.content)) block("style imports or URLs require full validation");
          // `@import`, `@use` and `@forward` of repository stylesheets become asset dependencies of the
          // component; a computed target or one that names no repository file (a package, an alias) blocks.
          const imports = readStyleImports(style.content, `${path}.${style.lang ?? "css"}`);
          if (imports.dynamic) block("style imports or URLs require full validation");
          for (const specifier of imports.specifiers) {
            if (specifier.startsWith("sass:")) continue;
            const target = resolveStyleImport(path, specifier, (candidate) => repositoryFiles.has(candidate));
            if (target === undefined) { block("style imports or URLs require full validation"); continue; }
            recordRead(join(context.repoPath, target));
            result.assetPaths.push(target);
            result.edges.push({ from: path, to: target, kind: "asset" });
          }
        }
        result.virtualSources.push({ path, source });
      } catch (error) {
        const detail = String(error instanceof Error ? error.message : error).replaceAll(context.repoPath, "<repo>").split("\n")[0].slice(0, 240);
        block(`component could not be analyzed: ${detail}`);
      } finally {
        // compiler-sfc caches parsed imported types globally. Do not let a later
        // component or a second analysis reuse stale types or bypass filesystem reads.
        measure("typeCacheInvalidation", () => { for (const dependency of typeDependencies) invalidateTypeCache(join(context.repoPath, dependency)); });
      }
    }
    return result;
  },
};
