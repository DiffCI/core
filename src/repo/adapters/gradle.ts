import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { contribution, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Gradle multi-project builds, step 1 of #68: map files to the subprojects that `settings.gradle(.kts)`
 * includes, using the default `src/main` / `src/test` source sets. Gradle build files are code, not data:
 * only simple, recognisable forms are trusted, and anything else records a blocker so the full suite runs.
 * Gradle itself is never executed.
 *
 * Step 2 follows project dependencies (`implementation project(":core")`, `api(projects.core)`) declared
 * in a build file's own top-level `dependencies` block; any other project reference is a blocker, so an
 * unfollowed edge never reads as "nothing affected".
 */

interface GradleProject {
  /** Gradle project path: ":" for the root project, ":services:api" for a subproject. */
  path: string;
  /** Directory relative to the repository, "" for the root project. */
  dir: string;
}

const SETTINGS_FILES = ["settings.gradle.kts", "settings.gradle"];
const BUILD_FILES = ["build.gradle.kts", "build.gradle"];
const JVM_SOURCE = /\.(?:java|kt|groovy|scala)$/;
const TEST_FIXTURES_PLUGIN = /^(?:`java-test-fixtures`|id\s*\(\s*(["'])java-test-fixtures\1\s*\)|id\s+(["'])java-test-fixtures\2)\s*;?$/;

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

/** Lines of the build file's top-level `dependencies { }` blocks that sit directly in the block. String
 * contents are skipped when counting braces. */
function dependencyLines(text: string): string[] {
  const lines: string[] = [];
  let depth = 0;
  let inDependencies = false;
  let blockDepth = 0;
  let line = "";
  let lineDepth = 0;
  const flush = () => {
    if (inDependencies && lineDepth === blockDepth + 1 && line.trim()) lines.push(line);
    line = "";
    lineDepth = depth;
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
        depth++;
        continue;
      }
      depth++;
    } else if (char === "}") {
      depth--;
      if (inDependencies && depth === blockDepth) { flush(); inDependencies = false; continue; }
    }
    line += char;
  }
  flush();
  return lines;
}

/** One declaration: `implementation project(':core')`, `api(project(":core"))`,
 * `testImplementation(testFixtures(project(":core")))`, `implementation(projects.services.api)`, or the
 * `project(path: ':core', configuration: 'x')` form. A trailing `{ exclude(...) }` may follow. */
const PROJECT_DEPENDENCY = /^\s*[A-Za-z_]\w*\s*\(?\s*(?:(?:testFixtures|platform|enforcedPlatform)\s*\(\s*)?(?:project\s*\(\s*(?:path\s*[:=]\s*)?(["'])([A-Za-z0-9_.:-]+)\1\s*(?:,\s*(?:configuration\s*[:=]\s*)?(["'])[^"'$]*\3\s*)?\)|projects((?:\s*\.\s*[A-Za-z_]\w*)+))\s*\)*\s*(?:\{.*)?$/;
const PROJECT_REFERENCE = /\bproject\s*\(|\bprojects\s*\./g;

/** Gradle's type-safe project accessor for a project path: `:services:my-api` → `services.myApi`. */
function accessor(path: string): string {
  return path.slice(1).split(":").map(name => name.replace(/[-_]+([A-Za-z0-9])/g, (_, next: string) => next.toUpperCase())).join(".");
}

/** Resolves `project("x")` the way Gradle does: absolute with a leading colon, else relative to `from`. */
function resolveProjectPath(from: GradleProject, path: string): string {
  if (path.startsWith(":")) return path;
  return from.path === ":" ? `:${path}` : `${from.path}:${path}`;
}

/** Project paths a build file's own `dependencies` depend on. Any project reference elsewhere (a
 * `subprojects {}` block, a computed path, an unknown project) is a blocker, never a guess. */
export function gradleProjectDependencies(file: string, source: string, from: GradleProject, projects: GradleProject[]): { targets: string[]; blockers: string[] } {
  const text = stripGradleComments(source);
  const known = new Set(projects.map(project => project.path));
  const byAccessor = new Map(projects.filter(project => project.path !== ":").map(project => [accessor(project.path), project.path]));
  const targets: string[] = [];
  const blockers: string[] = [];
  let followed = 0;
  for (const line of dependencyLines(text)) {
    if (!(line.match(PROJECT_REFERENCE)?.length)) continue;
    const match = PROJECT_DEPENDENCY.exec(line);
    if (!match || line.match(PROJECT_REFERENCE)!.length !== 1) continue;
    const target = match[4] !== undefined ? byAccessor.get(match[4].replace(/\s/g, "").slice(1)) : resolveProjectPath(from, match[2]!);
    if (target === undefined || !known.has(target)) {
      blockers.push(`Gradle ${file}: dependency on a project settings does not include requires full validation`);
      continue;
    }
    followed++;
    targets.push(target);
  }
  // Every reference must have been a followed declaration: one in `subprojects {}`, `allprojects {}`,
  // `configure(...)`, a computed path, or a dependency spread over several lines is not.
  const code = text.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, quoted => quoted[0] + " ".repeat(quoted.length - 2) + quoted[0]);
  if ((code.match(PROJECT_REFERENCE)?.length ?? 0) > followed + blockers.length) {
    blockers.push(`Gradle ${file}: a project reference outside a plain dependencies declaration requires full validation`);
  }
  if (/\bevaluationDependsOn\b/.test(text)) blockers.push(`Gradle ${file}: evaluationDependsOn requires full validation`);
  return { targets: [...new Set(targets)].filter(target => target !== from.path).sort(), blockers: [...new Set(blockers)] };
}

function owningProject(projects: GradleProject[], file: string): GradleProject {
  return projects.filter(project => !project.dir || file.startsWith(project.dir + "/"))
    .sort((a, b) => b.dir.length - a.dir.length)[0]!;
}

function inProject(project: GradleProject, pattern: string): RegExp {
  const prefix = project.dir ? project.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/" : "";
  return new RegExp(`^${prefix}${pattern}`);
}

/** Trust an unconditional declaration in a simple leading plugins block of the owning build file. */
function appliesTestFixtures(text: string): boolean {
  const block = /^\s*plugins\s*\{([^{}]*)\}/.exec(text)?.[1];
  if (!block || /"""|'''|\//.test(block)) return false;
  const lines = block.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.some((line, index) => TEST_FIXTURES_PLUGIN.test(line) && !/^(?:\.|apply\b|version\b)/.test(lines[index + 1] ?? ""));
}

export function analyzeGradle(context: AdapterContext): AdapterContribution {
  const result = contribution(gradleAdapter);
  const settingsFile = SETTINGS_FILES.find(file => context.files.includes(file));
  if (!settingsFile) { result.blockers.push("Gradle analysis found no settings.gradle or settings.gradle.kts"); return result; }
  const read = (path: string) => readFileSync(posix.join(context.repoPath, path), "utf8");
  const settings = parseGradleSettings(settingsFile, read(settingsFile));
  result.blockers.push(...settings.blockers);
  const projects = settings.projects;

  // Both build tools at the root: which one CI runs, and so which tests exist, is not knowable statically.
  if (context.files.includes("pom.xml")) result.blockers.push("Gradle and Maven builds in one repository require full validation");
  // Convention plugins can change source sets and dependencies for every project that applies them.
  if (context.files.some(file => /^(?:buildSrc|build-logic)\//.test(file))) {
    result.blockers.push("Gradle buildSrc or build-logic convention plugins require full validation");
  }

  // Project dependencies (#68 step 2): `implementation`, `api`, `testImplementation` and any other
  // configuration, in the Groovy or Kotlin DSL. Each becomes an edge between the projects' anchors, so a
  // change reaches the tests of every project that depends on its project, transitively.
  const dependsOn = new Map<GradleProject, string[]>();
  const fixtureProjects = new Set<GradleProject>();
  for (const project of projects) {
    const buildFiles = BUILD_FILES.map(name => project.dir ? `${project.dir}/${name}` : name).filter(path => context.files.includes(path));
    for (const path of buildFiles) {
      const source = read(path);
      const text = stripGradleComments(source);
      if (buildFiles.length === 1 && appliesTestFixtures(text)) fixtureProjects.add(project);
      if (/\bsourceSets\b/.test(text)) result.blockers.push(`Gradle ${path}: custom sourceSets require full validation`);
      if (/\bapply\s*\(?\s*from\b/.test(text)) result.blockers.push(`Gradle ${path}: script plugins require full validation`);
      const dependencies = gradleProjectDependencies(path, source, project, projects);
      result.blockers.push(...dependencies.blockers);
      dependsOn.set(project, [...(dependsOn.get(project) ?? []), ...dependencies.targets]);
    }
  }

  const members = new Map<GradleProject, string[]>();
  const resources = new Map<GradleProject, string[]>();
  const outside = new Set<string>();
  for (const file of context.files) {
    const project = owningProject(projects, file);
    if (JVM_SOURCE.test(file)) {
      if (/^(?:buildSrc|build-logic)\//.test(file)) continue;
      const sourceSets = fixtureProjects.has(project) ? "main|test|testFixtures" : "main|test";
      if (!/\.(?:java|kt)$/.test(file) || !inProject(project, `src/(?:${sourceSets})/(?:java|kotlin)/`).test(file)) {
        // Groovy, Scala, or Java/Kotlin outside the default source sets may still be compiled and run.
        if (!inProject(project, "src/(?:main|test)/resources/").test(file)) outside.add(project.path);
        continue;
      }
      members.set(project, [...(members.get(project) ?? []), file]);
      result.sourcePaths.push(file);
      // Gradle detects test classes by scanning compiled classes, not by name, so every file in the
      // test source set may hold tests.
      if (inProject(project, "src/test/(?:java|kotlin)/").test(file)) {
        result.testFiles.push(file);
        result.testPackages[file] = project.path;
      }
    } else if (inProject(project, "src/(?:main|test)/resources/").test(file)) {
      resources.set(project, [...(resources.get(project) ?? []), file]);
      result.assetPaths.push(file);
    }
  }
  for (const path of [...outside].sort()) {
    const label = path === ":" ? "root project" : `project ${path}`;
    result.blockers.push(`Gradle ${label}: JVM sources outside src/{main,test}/{java,kotlin} require full validation`);
  }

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
  for (const project of projects) {
    const anchor = anchors.get(project.path);
    for (const target of new Set(dependsOn.get(project) ?? [])) {
      const targetAnchor = anchors.get(target);
      if (anchor && targetAnchor && targetAnchor !== anchor) result.edges.push({ from: anchor, to: targetAnchor, kind: "import" });
    }
  }

  if (!result.sourcePaths.length) result.blockers.push("Gradle build contains no Java or Kotlin sources");
  // Commands run through the wrapper, which pins the Gradle version the repository builds with (#68 step 3).
  result.gradleWrapper = context.files.includes("gradlew");
  return result;
}

/** Registered in REPOSITORY_ADAPTERS (#68 step 4). */
export const gradleAdapter: RepositoryAdapter = {
  id: "gradle", version: "5", kind: "language",
  detect: ({ files }) => SETTINGS_FILES.some(file => files.includes(file)) && files.some(file => /\.(?:java|kt)$/.test(file)),
  analyze: analyzeGradle,
};
