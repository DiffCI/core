import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { androidPlugins, androidSourceSet, catalogPlugins, gradleUnitTestTasks, readAndroidLayout, testTargetProject, type AndroidLayout, type AndroidSourceSet } from "./android.js";
import { gitIgnoreMatcher } from "../gitignore.js";
import { missingFolderIsEmpty } from "./gradle-missing-folders.js";
import { withoutHarmlessWords } from "./gradle-scripts.js";
import { readSourceSetFolders, type SourceKind } from "./gradle-source-sets.js";
import { contribution, namesPathInside, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Gradle multi-project builds, step 1 of #68: map files to the subprojects that `settings.gradle(.kts)`
 * includes, using the default `src/main` / `src/test` source sets. Gradle build files are code, not data:
 * only simple, recognisable forms are trusted, and anything else records a blocker so the full suite runs.
 * Gradle itself is never executed.
 *
 * Step 2 follows project dependencies (`implementation project(":core")`, `api(projects.core)`) declared
 * in a build file's own top-level `dependencies` block; any other project reference is a blocker, so an
 * unfollowed edge never reads as "nothing affected".
 *
 * Android projects (#586) add the source sets of their build types and flavours, resources, assets and manifests.
 * Instrumented tests (`src/androidTest`) need a device: they are reported apart from the unit tests.
 * Folders that a `sourceSets` block adds as plain literals belong to that source set (#623).
 */

interface GradleProject {
  /** Gradle project path: ":" for the root project, ":services:api" for a subproject. */
  path: string;
  /** Directory relative to the repository, "" for the root project. */
  dir: string;
}

const SETTINGS_FILES = ["settings.gradle.kts", "settings.gradle"];
const BUILD_FILES = ["build.gradle.kts", "build.gradle"];
const GRADLE_TEXT = /\.gradle(?:\.kts)?$/;
const JVM_SOURCE = /\.(?:java|kt|groovy|scala)$/;

/** Removes `//` and `/* *\/` comments outside string literals, so commented-out includes don't count. */
export function stripGradleComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    const next = source[i + 1];
    if (char === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) return out;
      // Keep line breaks so line-based statements stay apart.
      out += source.slice(i, end + 2).replace(/[^\n]/g, " ");
      i = end + 2;
      continue;
    }
    if (char === "\"" || char === "'") {
      const quote = source.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
      let j = i + quote.length;
      while (j < source.length && !source.startsWith(quote, j)) j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, j + quote.length);
      i = j + quote.length;
      continue;
    }
    out += char;
    i++;
  }
  return out;
}

/** The text of the arguments after `include` at `start`: a parenthesised list, or Groovy's command form,
 * which may continue on the next line after a trailing comma. */
function includeArguments(text: string, start: number): string | undefined {
  let i = start;
  while (text[i] === " " || text[i] === "\t") i++;
  if (text[i] === "(") {
    let depth = 0;
    for (let j = i; j < text.length; j++) {
      if (text[j] === "(") depth++;
      else if (text[j] === ")" && --depth === 0) return text.slice(i + 1, j);
    }
    return undefined;
  }
  let end = i;
  for (;;) {
    const lineEnd = text.indexOf("\n", end);
    const line = text.slice(end, lineEnd === -1 ? text.length : lineEnd);
    if (lineEnd === -1 || !line.trimEnd().endsWith(",")) return text.slice(i, lineEnd === -1 ? text.length : lineEnd);
    end = lineEnd + 1;
  }
}

/** A plain string literal, without Groovy or Kotlin interpolation. */
function literal(argument: string): string | undefined {
  const match = /^\s*(["'])([^"'$\\]*)\1\s*$/.exec(argument);
  return match ? match[2] : undefined;
}

/** Gradle resolves `include("a:b")` relative to the root and includes every ancestor (`:a`) too. */
function projectPaths(name: string): string[] | undefined {
  const segments = name.replace(/^:/, "").split(":");
  if (!segments.length || segments.some(segment => !/^[A-Za-z0-9_.-]+$/.test(segment) || segment === "." || segment === "..")) return undefined;
  return segments.map((_, index) => ":" + segments.slice(0, index + 1).join(":"));
}

export interface GradleSettings { projects: GradleProject[]; blockers: string[] }

/** Reads `include` statements from settings source. Anything dynamic is a blocker, never a guess. */
export function parseGradleSettings(file: string, source: string): GradleSettings {
  const text = stripGradleComments(source);
  const blockers: string[] = [];
  const paths = new Set<string>();
  if (/\binclude(?:Build|Flat)\b/.test(text)) blockers.push(`Gradle ${file}: included builds require full validation`);
  // A custom projectDir, a renamed build file, or includes built in loops and conditions can't be read statically.
  if (/\bprojectDir\b|\bbuildFileName\b|\.each\b|\bforEach\b|\bfor\s*\(|\bwhile\s*\(|\bif\s*\(|\bfile\s*\(|\bnew\s+File\b|\blistFiles\b/.test(text)) {
    blockers.push(`Gradle ${file}: dynamic project layout requires full validation`);
  }
  const include = /\binclude\b(?!\s*[=.])/g;
  let match: RegExpExecArray | null;
  while ((match = include.exec(text))) {
    const args = includeArguments(text, match.index + match[0].length);
    const names = args?.split(",").map(literal);
    if (!names?.length || names.some(name => name === undefined)) {
      blockers.push(`Gradle ${file}: include with a computed project name requires full validation`);
      continue;
    }
    for (const name of names as string[]) {
      const expanded = projectPaths(name);
      if (!expanded) { blockers.push(`Gradle ${file}: unsupported project name ${JSON.stringify(name)} requires full validation`); continue; }
      for (const path of expanded) paths.add(path);
    }
  }
  const projects = [{ path: ":", dir: "" }, ...[...paths].sort().map(path => ({ path, dir: path.slice(1).replace(/:/g, "/") }))];
  return { projects, blockers: [...new Set(blockers)] };
}

/** Lines of the build file's top-level `dependencies { }` blocks, each with the headers of the blocks inside
 * `dependencies` it starts in (`["constraints"]`, `["coreProjects.each"]`; none for a direct line). String
 * contents are skipped when counting braces. */
function dependencyLines(text: string): Array<{ line: string; within: string[] }> {
  const lines: Array<{ line: string; within: string[] }> = [];
  const headers: string[] = [];
  let within: string[] = [];
  let depth = 0;
  let inDependencies = false;
  let blockDepth = 0;
  let line = "";
  let lineDepth = 0;
  const flush = () => {
    if (inDependencies && lineDepth > blockDepth && line.trim()) lines.push({ line, within });
    line = "";
    lineDepth = depth;
    within = [...headers];
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "\"" || char === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== char && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      line += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (char === "\n") { flush(); continue; }
    if (char === "{") {
      if (depth === 0 && /\bdependencies\s*$/.test(text.slice(Math.max(0, i - 40), i))) {
        inDependencies = true;
        blockDepth = 0;
        line = "";
        lineDepth = 1;
        headers.length = 0;
        within = [];
        depth++;
        continue;
      }
      if (inDependencies) headers.push(line.trim());
      depth++;
    } else if (char === "}") {
      depth--;
      if (inDependencies && depth === blockDepth) { flush(); inDependencies = false; continue; }
      if (inDependencies) headers.pop();
    }
    line += char;
  }
  flush();
  return lines;
}

/** One declaration: `implementation project(':core')`, `api(project(":core"))`,
 * `testImplementation(testFixtures(project(":core")))`, `implementation(projects.services.api)`, or the
 * `project(path: ':core', configuration: 'x')` form. A trailing `{ exclude(...) }` may follow. */
const PROJECT_DEPENDENCY = /^\s*(?:[A-Za-z_]\w*|"[A-Za-z_]\w*")\s*\(?\s*(?:(?:testFixtures|platform|enforcedPlatform)\s*\(\s*)?(?:project\s*\(\s*(?:path\s*[:=]\s*)?(["'])([A-Za-z0-9_.:-]+)\1\s*(?:,\s*(?:configuration\s*[:=]\s*)?(["'])[^"'$]*\3\s*)?\)|projects((?:\s*\.\s*[A-Za-z_]\w*)+))\s*\)*\s*(?:\{.*)?$/;
const PROJECT_REFERENCE = /\bproject\s*\(|\bprojects\s*\./g;
/** One declaration on a project whose path is computed: `jacocoAggregation(project(":${it.name}"))`. */
const COMPUTED_DEPENDENCY = /^\s*[A-Za-z_]\w*\s*\(?\s*(?:(?:testFixtures|platform|enforcedPlatform)\s*\(\s*)?project\s*\((?:[^{}$]|\$\{[^{}]*\}|\$(?!\{))*\)\s*$/;
/** A loop over a collection, `coreProjects.each` or `listOf(":a").forEach`: its body declares this project's dependencies. */
const LOOP_HEADER = /^[A-Za-z_][\w.]*(?:\([^(){}]*\))?\s*\.\s*(?:each|forEach)$/;
const LOOP_LINE = /^\s*([^{}]*\.\s*(?:each|forEach))\s*\{\s*(?:[A-Za-z_]\w*\s*->)?([^\n]*)\}\s*$/;

/** A computed declaration, alone in the block or in one loop. It may name any project, but only as a dependency
 * of the project that declares it. */
function computedDependency(line: string, within: string[]): boolean {
  if (!within.length) {
    const loop = LOOP_LINE.exec(line);
    return loop ? LOOP_HEADER.test(loop[1]!.trim()) && COMPUTED_DEPENDENCY.test(loop[2]!) : COMPUTED_DEPENDENCY.test(line);
  }
  return within.length === 1 && LOOP_HEADER.test(within[0]!) && COMPUTED_DEPENDENCY.test(line.replace(/^\s*[A-Za-z_]\w*\s*->/, ""));
}

/** Gradle's type-safe project accessor for a project path: `:services:my-api` → `services.myApi`. */
function accessor(path: string): string {
  return path.slice(1).split(":").map(name => name.replace(/[-_]+([A-Za-z0-9])/g, (_, next: string) => next.toUpperCase())).join(".");
}

/** Resolves `project("x")` the way Gradle does: absolute with a leading colon, else relative to `from`. */
function resolveProjectPath(from: GradleProject, path: string): string {
  if (path.startsWith(":")) return path;
  return from.path === ":" ? `:${path}` : `${from.path}:${path}`;
}

/** Project paths a build file's own `dependencies` depend on. A computed path may be any project, so it counts as
 * a dependency on every one (#544). `constraints` align versions and add no dependency by themselves. Any project
 * reference elsewhere (a `subprojects {}` block, an unknown project) is a blocker, never a guess. */
export function gradleProjectDependencies(file: string, source: string, from: GradleProject, projects: GradleProject[]): { targets: string[]; constraints: string[]; blockers: string[] } {
  const text = stripGradleComments(source);
  const known = new Set(projects.map(project => project.path));
  const byAccessor = new Map(projects.filter(project => project.path !== ":").map(project => [accessor(project.path), project.path]));
  const targets: string[] = [];
  const constraints: string[] = [];
  const blockers: string[] = [];
  let followed = 0;
  for (const { line, within } of dependencyLines(text)) {
    if (line.match(PROJECT_REFERENCE)?.length !== 1) continue;
    const constraint = within.length === 1 && within[0] === "constraints";
    const match = within.length && !constraint ? null : PROJECT_DEPENDENCY.exec(line);
    if (!match) {
      if (!computedDependency(line, within)) continue;
      followed++;
      targets.push(...known);
      continue;
    }
    const target = match[4] !== undefined ? byAccessor.get(match[4].replace(/\s/g, "").slice(1)) : resolveProjectPath(from, match[2]!);
    if (target === undefined || !known.has(target)) {
      blockers.push(`Gradle ${file}: dependency on a project settings does not include requires full validation`);
      continue;
    }
    followed++;
    (constraint ? constraints : targets).push(target);
  }
  // Every reference must have been a followed declaration: one in `subprojects {}`, `allprojects {}`,
  // `configure(...)`, a computed path, or a dependency spread over several lines is not.
  const code = text.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, quoted => quoted[0] + " ".repeat(quoted.length - 2) + quoted[0]);
  if ((code.match(PROJECT_REFERENCE)?.length ?? 0) > followed + blockers.length) {
    blockers.push(`Gradle ${file}: a project reference outside a plain dependencies declaration requires full validation`);
  }
  if (/\bevaluationDependsOn\b/.test(text)) blockers.push(`Gradle ${file}: evaluationDependsOn requires full validation`);
  const others = (paths: string[]) => [...new Set(paths)].filter(path => path !== from.path).sort();
  return { targets: others(targets), constraints: others(constraints), blockers: [...new Set(blockers)] };
}

function owningProject(projects: GradleProject[], file: string): GradleProject {
  return projects.filter(project => !project.dir || file.startsWith(project.dir + "/"))
    .sort((a, b) => b.dir.length - a.dir.length)[0]!;
}

function inProject(project: GradleProject, pattern: string): RegExp {
  const prefix = project.dir ? project.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/" : "";
  return new RegExp(`^${prefix}${pattern}`);
}

/** Trust an unconditional declaration in the owning build file: in a simple leading plugins block, or as
 * its own top-level `apply plugin: "..."` statement. */
function appliesPlugin(text: string, plugin: string): boolean {
  const applied = new RegExp(`^apply\\s*(?:\\(\\s*)?plugin\\s*[:=]\\s*(["'])${plugin}\\1\\s*\\)?\\s*;?$`);
  if (!/"""|'''/.test(text) && topLevelLines(text).some(line => applied.test(line.trim()))) return true;
  const declared = new RegExp(`^(?:\`${plugin}\`|${plugin}|id\\s*\\(\\s*(["'])${plugin}\\1\\s*\\)|id\\s+(["'])${plugin}\\2)\\s*;?$`);
  const block = /^\s*plugins\s*\{([^{}]*)\}/.exec(text)?.[1];
  if (!block || /"""|'''|\//.test(block)) return false;
  const lines = block.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.some((line, index) => declared.test(line) && !/^(?:\.|apply\b|version\b)/.test(lines[index + 1] ?? ""));
}

/** Lines that start and end outside every block and argument list. String contents are skipped. */
function topLevelLines(text: string): string[] {
  const code = text.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, quoted => quoted[0] + " ".repeat(quoted.length - 2) + quoted[0]);
  const lines: string[] = [];
  let depth = 0;
  let start = 0;
  let nested = false;
  for (let i = 0; i <= code.length; i++) {
    const char = code[i];
    if (char === undefined || char === "\n") {
      if (!nested && depth === 0) lines.push(text.slice(start, i));
      start = i + 1;
      nested = depth !== 0;
    } else if (char === "{" || char === "(" || char === "[") depth++;
    else if (char === "}" || char === ")" || char === "]") depth--;
  }
  return lines;
}

/** Reads of the project's own source sets, `from sourceSets.main.allSource`: they change no source set. */
const SOURCE_SET_READ = /(?<![.\w])sourceSets\s*(?:\.\s*(?:main|test)\b(?:\s*\.\s*get\s*\(\s*\))?|\[\s*(["'])(?:main|test)\1\s*\])\s*\.\s*(?:allSource|allJava|output|runtimeClasspath|compileClasspath)\b(?!\s*[.+\-=({[<])/g;
function customSourceSets(text: string): boolean {
  return /\bsourceSets\b/.test(text.replace(SOURCE_SET_READ, ""));
}

/** Whether custom source sets name only directories inside the project, as plain string literals. */
function sourceSetsStayInside(text: string): boolean {
  return !/\.\.|\$|\brootDir\b|\brootProject\b|\bparent\b|\bfile(?:s|Tree)?\s*\(|\bsource\s*[(+]|["'](?:[/\\]|[A-Za-z]:|file:)/.test(text)
    && [...text.matchAll(/\b(?:srcDirs?|setSrcDirs)\b\s*([^\n]*)/g)].every(match => /^(?:\+?=\s*)?\(?\s*(?:listOf\s*\(\s*|setOf\s*\(\s*|\[\s*)?(["'])[^"'\n]*\1(?:\s*,\s*(["'])[^"'\n]*\2)*[\s)\]};]*$/.test(match[1]!));
}

const APPLY_FROM = /\bapply\s*\(?\s*from\b/g;
const LITERAL_SCRIPT = /^\s*apply\s*(?:\(\s*)?from\s*[:=]\s*(?:rootProject\s*\.\s*file\s*\(\s*(["'])([^"'$\\\n]+)\1\s*\)|(["'])(\$(?:rootDir|\{\s*rootDir\s*\}|\{\s*rootProject\.projectDir\s*\})\/)?([^"'$\\\n]+)\3)\s*\)?\s*;?\s*$/;

/** Files of the script plugins a build file applies, or undefined when one can't be read statically. A path from
 * the root directory means the same file in any block; a relative one depends on the project it applies to, so it
 * is followed only at the top level. */
function scriptPlugins(text: string, project: GradleProject, files: ReadonlySet<string>): string[] | undefined {
  const count = text.match(APPLY_FROM)?.length ?? 0;
  if (!count) return [];
  const top = new Set(topLevelLines(text));
  const scripts: string[] = [];
  for (const line of text.split("\n")) {
    const match = LITERAL_SCRIPT.exec(line);
    if (!match) continue;
    const fromRoot = match[2] !== undefined || match[4] !== undefined;
    if (!fromRoot && !top.has(line)) return undefined;
    const written = match[2] ?? match[5]!;
    if (/^[/\\]|^[A-Za-z][\w+.-]*:/.test(written)) return undefined;
    const path = posix.normalize(posix.join(fromRoot ? "" : project.dir, written));
    if (!files.has(path)) return undefined;
    scripts.push(path);
  }
  return scripts.length === count ? scripts : undefined;
}

/** A script plugin that can change what a project compiles or depends on, or reach another project. */
function scriptChangesLayout(script: string): boolean {
  const text = withoutHarmlessWords(script);
  return customSourceSets(text) || /\b(?:srcDirs?|setSrcDirs|allprojects|subprojects|childProjects|rootProject|gradle|configure|evaluationDependsOn|findProject|suites|JvmTestSuite|buildscript)\b|\bprojects?\s*[(]|\bprojects\s*\.|\bapply\s*\(?\s*(?:from|to)\b|\bapply\s*[{<]|\bapply\s*\(?\s*plugin\s*[:=](?!\s*["'])|\bsource\s*[(+]/.test(text);
}

/** A folder that `sourceSets` adds: the role of its source set, and the name the build file gives the set. */
interface SourceFolder { dir: string; kind: SourceKind; role: AndroidSourceSet; set: string }

/** The source set a name stands for in its project, or undefined when the project declares no such set. */
function sourceSetRole(name: string, layout: AndroidLayout | undefined, device: boolean): AndroidSourceSet | undefined {
  if (!layout) return name === "main" || name === "test" ? name : undefined;
  const role = androidSourceSet(name, layout);
  // A com.android.test project has no unit tests, so `src/test` there is not explained.
  return !device ? role : role === "main" ? "androidTest" : undefined;
}

/** Folders a build file's `sourceSets` adds, and the projects whose resources it borrows, or undefined when one can't be followed: its source set is unknown,
 * it reaches into another project, or it holds no committed file and a task may generate what is in it. */
function addedSourceFolders(repoPath: string, text: string, project: GradleProject, projects: GradleProject[], files: readonly string[], layout: AndroidLayout | undefined, device: boolean): { folders: SourceFolder[]; lenders: GradleProject[] } | undefined {
  const prefix = project.dir ? `${project.dir}/` : "";
  const written = readSourceSetFolders(text.replace(SOURCE_SET_READ, ""), layout !== undefined);
  if (!written || [...written.sets].some(set => !sourceSetRole(set, layout, device))) return undefined;
  const folders: SourceFolder[] = [];
  const lenders: GradleProject[] = [];
  const ignores = gitIgnoreMatcher(file => files.includes(file) ? readFileSync(posix.join(repoPath, file), "utf8") : undefined);
  // `files` is what is on disk: after a local build that includes generated files, which Git ignores.
  const isIgnored = (file: string) => file.split("/").some((_, index, parts) => ignores(parts.slice(0, index + 1).join("/")));
  for (const { set, kind, dir } of written.added) {
    const role = sourceSetRole(set, layout, device)!;
    if (!layout && (kind === "res" || kind === "assets")) return undefined;
    const path = `${prefix}${dir}/`;
    if (dir.startsWith("../")) {
      // Another project's resources (#627). They already belong to it, so depending on it is enough. Its device
      // test resources would not: only its device tests see those.
      const shared = posix.normalize(path);
      const lender = owningProject(projects, shared);
      if (role !== "test" || lender === project || !/^src\/(?:main|test)\/resources\/$/.test(lender.dir ? shared.slice(lender.dir.length + 1) : shared)
        || !files.some(file => file.startsWith(shared) && !isIgnored(file))) return undefined;
      lenders.push(lender);
      continue;
    }
    if (projects.some(other => other !== project && (path.startsWith(`${other.dir}/`) && other.dir.length > project.dir.length || `${other.dir}/`.startsWith(path)))) return undefined;
    if (dir !== `src/${set}/${kind}` && !files.some(file => file.startsWith(path) && !isIgnored(file))) {
      // Git may ignore a generated asset by its type alone, which says nothing about the folder.
      if (kind !== "java" && kind !== "kotlin") return undefined;
      const at = (file: string) => posix.join(repoPath, file);
      if (!missingFolderIsEmpty(prefix + dir, dir, files, file => GRADLE_TEXT.test(file) ? stripGradleComments(readFileSync(at(file), "utf8")) : readFileSync(at(file), "utf8"), file => existsSync(at(file)))) return undefined;
    }
    folders.push({ dir, kind, role, set });
  }
  return { folders, lenders };
}

export function analyzeGradle(context: AdapterContext): AdapterContribution {
  const result = contribution(gradleAdapter);
  const settingsFile = SETTINGS_FILES.find(file => context.files.includes(file));
  if (!settingsFile) { result.blockers.push("Gradle analysis found no settings.gradle or settings.gradle.kts"); return result; }
  const read = (path: string) => readFileSync(posix.join(context.repoPath, path), "utf8");
  const settings = parseGradleSettings(settingsFile, read(settingsFile));
  result.blockers.push(...settings.blockers);
  const projects = settings.projects;

  // Both build tools at the root: which tests exist depends on the one CI runs (jvm-build.ts).
  if (context.files.includes("pom.xml") && context.profile.jvmBuild !== "gradle") result.blockers.push("Gradle and Maven builds in one repository require full validation");
  // Convention plugins can change source sets and dependencies for every project that applies them.
  if (context.files.some(file => /^(?:buildSrc|build-logic)\//.test(file))) {
    result.blockers.push("Gradle buildSrc or build-logic convention plugins require full validation");
  }

  // Project dependencies (#68 step 2): `implementation`, `api`, `testImplementation` and any other
  // configuration, in the Groovy or Kotlin DSL. Each becomes an edge between the projects' anchors, so a
  // change reaches the tests of every project that depends on its project, transitively.
  const tracked = new Set(context.files);
  const dependsOn = new Map<GradleProject, string[]>();
  const constrains = new Map<GradleProject, string[]>();
  const fixtureProjects = new Set<GradleProject>();
  const native = new Set<GradleProject>();
  const deviceProjects = new Set<GradleProject>();
  const testTargets = new Map<GradleProject, string>();
  const groovyProjects = new Set<GradleProject>();
  const buildTexts: Array<{ project: GradleProject; text: string }> = [];
  // Blockers whose hidden inputs belong to one project (#544); confined to it below when its edges allow.
  const projectBlockers: Array<{ project: GradleProject; reason: string }> = [];
  const label = (project: GradleProject) => project.path === ":" ? "root project" : `project ${project.path}`;
  const catalog = tracked.has("gradle/libs.versions.toml") ? catalogPlugins(read("gradle/libs.versions.toml")) : new Map<string, string>();
  const android = new Map<GradleProject, AndroidLayout>();
  const added = new Map<GradleProject, SourceFolder[]>();
  for (const project of projects) {
    const buildFiles = BUILD_FILES.map(name => project.dir ? `${project.dir}/${name}` : name).filter(path => context.files.includes(path));
    for (const path of buildFiles) {
      const source = read(path);
      const text = stripGradleComments(source);
      buildTexts.push({ project, text });
      if (buildFiles.length === 1 && appliesPlugin(text, "java-test-fixtures")) fixtureProjects.add(project);
      if (buildFiles.length === 1 && appliesPlugin(text, "groovy")) groovyProjects.add(project);
      // A committed script that only configures publishing, signing or the like changes no edge or source set.
      // A change to the script itself requires full validation, like any build file.
      const scripts = scriptPlugins(text, project, tracked)?.map(script => stripGradleComments(read(script)));
      if (!scripts || scripts.some(scriptChangesLayout)) result.blockers.push(`Gradle ${path}: script plugins require full validation`);
      for (const script of scripts ?? []) buildTexts.push({ project, text: script });
      const plugins = buildFiles.length === 1 ? androidPlugins(text, catalog) : new Set<string>();
      if (["com.android.test", "com.android.application", "com.android.library", "com.android.dynamic-feature"].some(id => plugins.has(id))) {
        const { computed, ...layout } = readAndroidLayout([text, ...scripts ?? []]);
        android.set(project, layout);
        if (plugins.has("com.android.test")) {
          // All its code is device tests of another project, which no `dependencies` line has to name.
          deviceProjects.add(project);
          const target = testTargetProject(text);
          if (target && projects.some(other => other.path === target)) testTargets.set(project, target);
          else projectBlockers.push({ project, reason: `Gradle ${path}: a computed com.android.test targetProjectPath requires full validation` });
        }
        if (computed) projectBlockers.push({ project, reason: `Gradle ${path}: computed Android product flavours require full validation` });
        if (/\b(?:externalNativeBuild|ndkBuild)\b/.test([text, ...scripts ?? []].join("\n"))) native.add(project);
      }
      if (customSourceSets(text)) {
        const folders = buildFiles.length === 1 ? addedSourceFolders(context.repoPath, text, project, projects, context.files, android.get(project), deviceProjects.has(project)) : undefined;
        const reason = `Gradle ${path}: custom sourceSets require full validation`;
        if (folders) {
          added.set(project, folders.folders);
          dependsOn.set(project, [...(dependsOn.get(project) ?? []), ...folders.lenders.map(lender => lender.path)]);
        }
        else if (sourceSetsStayInside(text)) projectBlockers.push({ project, reason });
        else result.blockers.push(reason);
      }
      const dependencies = gradleProjectDependencies(path, source, project, projects);
      result.blockers.push(...dependencies.blockers);
      dependsOn.set(project, [...(dependsOn.get(project) ?? []), ...dependencies.targets, ...(testTargets.has(project) ? [testTargets.get(project)!] : [])]);
      constrains.set(project, [...(constrains.get(project) ?? []), ...dependencies.constraints]);
    }
  }

  const members = new Map<GradleProject, string[]>();
  const resources = new Map<GradleProject, string[]>();
  const outside = new Set<GradleProject>();
  const instrumented = new Map<GradleProject, string[]>();
  const testSourceSets = new Map<GradleProject, Set<string>>();
  /** Directories and manifests that Android packages into a project, whatever the files' names. */
  const androidResources = new Map<string, { project: GradleProject; device: boolean }>();
  const addSource = (project: GradleProject, file: string, sets: Array<{ role: AndroidSourceSet; set: string }>) => {
    result.sourcePaths.push(file);
    const tests = sets.filter(({ role }) => role === "test");
    if (tests.length || sets.some(({ role }) => role === "androidTest")) result.testFiles.push(file);
    // A file that unit and device tests share is a unit test file, and device tests see the project's files.
    if (sets.every(({ role }) => role === "androidTest")) {
      instrumented.set(project, [...(instrumented.get(project) ?? []), file]);
      return;
    }
    members.set(project, [...(members.get(project) ?? []), file]);
    if (!tests.length) return;
    result.testPackages[file] = project.path;
    for (const { set } of tests) testSourceSets.set(project, (testSourceSets.get(project) ?? new Set()).add(set));
  };
  const addResource = (project: GradleProject, file: string, roots: Array<{ root: string; role: AndroidSourceSet }>) => {
    for (const { root, role } of roots) {
      const path = project.dir ? `${project.dir}/${root}` : root;
      androidResources.set(path, { project, device: role === "androidTest" && androidResources.get(path)?.device !== false });
    }
    if (roots.some(({ role }) => role !== "androidTest")) resources.set(project, [...(resources.get(project) ?? []), file]);
    result.assetPaths.push(file);
  };
  for (const file of context.files) {
    const project = owningProject(projects, file);
    const layout = android.get(project);
    const folders = (added.get(project) ?? []).filter(({ dir }) => file.startsWith(project.dir ? `${project.dir}/${dir}/` : `${dir}/`));
    const sourceFolders = /\.(?:java|kt)$/.test(file) ? folders.filter(({ kind }) => kind === "java" || kind === "kotlin") : [];
    const resourceFolders = JVM_SOURCE.test(file) ? [] : folders.filter(({ kind }) => kind !== "java" && kind !== "kotlin").map(({ dir, role }) => ({ root: `${dir}/`, role }));
    if (layout) {
      const local = project.dir ? file.slice(project.dir.length + 1) : file;
      if (/(?:^|\/)(?:CMakeLists\.txt|Android\.mk|Application\.mk)$/.test(local)) native.add(project);
      const [, root, name, directory] = /^(src\/([^/]+)\/(?:(java|kotlin)\/|(?:res|assets|resources|aidl)\/|AndroidManifest\.xml$))/.exec(local) ?? [];
      const role = name === undefined ? undefined : sourceSetRole(name, layout, deviceProjects.has(project));
      if (role && directory && /\.(?:java|kt)$/.test(file)) sourceFolders.push({ dir: root!, kind: "java", role, set: name! });
      if (role && !directory && !JVM_SOURCE.test(file)) resourceFolders.push({ root: root!, role });
    } else if (folders.length) {
      const name = /^src\/(main|test)\/(?:(?:java|kotlin)|(resources))\//.exec(project.dir ? file.slice(project.dir.length + 1) : file);
      const role = name?.[1] as AndroidSourceSet | undefined;
      if (role && !name![2] && /\.(?:java|kt)$/.test(file)) sourceFolders.push({ dir: "", kind: "java", role, set: role });
      if (role && name![2] && !JVM_SOURCE.test(file)) resourceFolders.push({ root: `src/${role}/resources/`, role });
    }
    if (sourceFolders.length) { addSource(project, file, sourceFolders); continue; }
    if (resourceFolders.length) { addResource(project, file, resourceFolders); continue; }
    if (JVM_SOURCE.test(file)) {
      if (/^(?:buildSrc|build-logic)\//.test(file)) continue;
      // Benchmark and stress sources (`src/jmh`, `src/jcstress`) are compiled by their own tasks, never by `test`.
      // They count as inputs of their project, so a change to one still runs that project's tests.
      const sourceSets = `main|test|jmh|jcstress${fixtureProjects.has(project) ? "|testFixtures" : ""}`;
      const modeled = /\.(?:java|kt)$/.test(file) && inProject(project, `src/(?:${sourceSets})/(?:java|kotlin)/`).test(file)
        || groovyProjects.has(project) && /\.(?:java|groovy)$/.test(file) && inProject(project, "src/(?:main|test)/groovy/").test(file);
      if (!modeled) {
        // Groovy, Scala, or Java/Kotlin outside the default source sets may still be compiled and run.
        if (!inProject(project, "src/(?:main|test)/resources/").test(file)) outside.add(project);
        continue;
      }
      members.set(project, [...(members.get(project) ?? []), file]);
      result.sourcePaths.push(file);
      // Gradle detects test classes by scanning compiled classes, not by name, so every file in the
      // test source set may hold tests.
      if (inProject(project, "src/test/(?:java|kotlin|groovy)/").test(file)) {
        result.testFiles.push(file);
        result.testPackages[file] = project.path;
      }
    } else if (inProject(project, "src/(?:main|test)/resources/").test(file)) {
      resources.set(project, [...(resources.get(project) ?? []), file]);
      result.assetPaths.push(file);
    }
  }
  for (const project of [...outside].sort((a, b) => a.path < b.path ? -1 : 1)) {
    projectBlockers.push({ project, reason: `Gradle ${label(project)}: JVM sources outside src/{main,test}/{java,kotlin} require full validation` });
  }

  for (const project of native) projectBlockers.push({ project, reason: `Gradle ${label(project)}: native code (NDK or CMake) requires full validation` });

  // Selection is per subproject: every file of a project reaches every other, as the compiler sees them.
  // A resource-only project still gets an anchor, so a change to it reaches the projects that depend on it.
  const anchors = new Map<string, string>();
  for (const project of projects) {
    const sources = members.get(project) ?? [];
    const anchor = sources[0] ?? resources.get(project)?.[0];
    if (!anchor) continue;
    anchors.set(project.path, anchor);
    for (const file of sources) {
      if (file !== anchor) result.edges.push({ from: anchor, to: file, kind: "import" }, { from: file, to: anchor, kind: "import" });
    }
    for (const file of resources.get(project) ?? []) {
      if (file !== anchor) result.edges.push({ from: anchor, to: file, kind: "asset" });
    }
  }
  // Instrumented tests see their own project, but no other file sees them.
  const deviceAnchors = new Map<GradleProject, string>();
  for (const [project, files] of instrumented) {
    const first = files[0]!;
    deviceAnchors.set(project, first);
    const anchor = anchors.get(project.path);
    if (anchor) result.edges.push({ from: first, to: anchor, kind: "import" });
    for (const file of files.slice(1)) result.edges.push({ from: first, to: file, kind: "import" }, { from: file, to: first, kind: "import" });
  }
  for (const [root, { project, device }] of androidResources) {
    // A folder only device tests package may hold, or lie in, one that other files of the project use.
    const shared = members.get(project)?.some(file => file.startsWith(root))
      || [...androidResources].some(([other, { device }]) => !device && (other.startsWith(root) || root.startsWith(other)));
    const anchor = (device && !shared ? deviceAnchors.get(project) : undefined) ?? anchors.get(project.path);
    if (anchor) (result.androidResourceRoots ??= {})[root] = anchor;
  }
  if (instrumented.size) result.instrumentedTests = [...instrumented.values()].flat().sort();
  // A build that turns variants off may not have CI's variant task in every project; `test` always exists.
  if (android.size && !buildTexts.some(({ text }) => /\b(?:variantFilter|beforeVariants|enableUnitTest|unitTestVariants)\b/.test(text))) {
    const workflows = context.files.filter(file => /^\.github\/(?:workflows\/[^/]+|actions\/.+\/action)\.ya?ml$/.test(file)).map(read);
    for (const [project, layout] of android) {
      const tasks = gradleUnitTestTasks(workflows, project.path, layout, [...testSourceSets.get(project) ?? []]);
      if (tasks) (result.gradleTestTasks ??= {})[project.path] = tasks;
    }
  }
  result.jvmProjects = Object.fromEntries(projects.map(project => [project.dir, anchors.get(project.path) ?? deviceAnchors.get(project) ?? ""]));
  // A project without files (it only bundles dependencies) still passes its own dependencies on, so an edge to it
  // leads to the nearest projects with files behind it.
  const byPath = new Map(projects.map(project => [project.path, project]));
  const behind = (path: string, seen: Set<string>): string[] => {
    if (seen.has(path)) return [];
    seen.add(path);
    const anchor = anchors.get(path);
    return anchor ? [anchor] : (dependsOn.get(byPath.get(path)!) ?? []).flatMap(target => behind(target, seen));
  };
  for (const project of projects) {
    const anchor = anchors.get(project.path) ?? deviceAnchors.get(project);
    if (!anchor) continue;
    const seen = new Set<string>();
    const targets = [...(dependsOn.get(project) ?? []).flatMap(target => behind(target, seen)),
      ...(constrains.get(project) ?? []).flatMap(target => anchors.get(target) ?? [])];
    for (const target of new Set(targets)) if (target !== anchor) result.edges.push({ from: anchor, to: target, kind: "import" });
  }

  // A change inside the project, or one that reaches it or that it reaches, still falls back. The blocker stays
  // repository-wide for the root project, for a project no edge leads to, and when another build file names a path
  // inside the project's directory and so may compile its files.
  for (const { project, reason } of projectBlockers) {
    result.blockers.push(reason);
    if (project.dir && anchors.has(project.path) && !buildTexts.some(other => other.project !== project && namesPathInside(other.text, project.dir))) {
      (result.directoryBlockers ??= []).push({ directory: project.dir, reason });
    }
  }

  if (!result.sourcePaths.length) result.blockers.push("Gradle build contains no Java or Kotlin sources");
  // Commands run through the wrapper, which pins the Gradle version the repository builds with (#68 step 3).
  result.gradleWrapper = context.files.includes("gradlew");
  return result;
}

/** Registered in REPOSITORY_ADAPTERS (#68 step 4). */
export const gradleAdapter: RepositoryAdapter = {
  id: "gradle", version: "11", kind: "language",
  detect: ({ files }) => SETTINGS_FILES.some(file => files.includes(file)) && files.some(file => /\.(?:java|kt)$/.test(file)),
  analyze: analyzeGradle,
};
