import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { contribution, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

/**
 * Gradle multi-project builds, step 1 of #68: map files to the subprojects that `settings.gradle(.kts)`
 * includes, using the default `src/main` / `src/test` source sets. Gradle build files are code, not data:
 * only simple, recognisable forms are trusted, and anything else records a blocker so the full suite runs.
 * Gradle itself is never executed.
 *
 * Cross-project dependencies (`implementation project(":core")`) are step 2. Until then a build that
 * declares any records a blocker, so an unfollowed edge never reads as "nothing affected".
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

function owningProject(projects: GradleProject[], file: string): GradleProject {
  return projects.filter(project => !project.dir || file.startsWith(project.dir + "/"))
    .sort((a, b) => b.dir.length - a.dir.length)[0]!;
}

function inProject(project: GradleProject, pattern: string): RegExp {
  const prefix = project.dir ? project.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/" : "";
  return new RegExp(`^${prefix}${pattern}`);
}

export function analyzeGradle(context: AdapterContext): AdapterContribution {
  const result = contribution(gradleAdapter);
  const settingsFile = SETTINGS_FILES.find(file => context.files.includes(file));
  if (!settingsFile) { result.blockers.push("Gradle analysis found no settings.gradle or settings.gradle.kts"); return result; }
  const read = (path: string) => readFileSync(posix.join(context.repoPath, path), "utf8");
  const settings = parseGradleSettings(settingsFile, read(settingsFile));
  result.blockers.push(...settings.blockers);
  const projects = settings.projects;

  // Convention plugins can change source sets and dependencies for every project that applies them.
  if (context.files.some(file => /^(?:buildSrc|build-logic)\//.test(file))) {
    result.blockers.push("Gradle buildSrc or build-logic convention plugins require full validation");
  }

  for (const project of projects) {
    for (const name of BUILD_FILES) {
      const path = project.dir ? `${project.dir}/${name}` : name;
      if (!context.files.includes(path)) continue;
      const text = stripGradleComments(read(path));
      if (/\bsourceSets\b/.test(text)) result.blockers.push(`Gradle ${path}: custom sourceSets require full validation`);
      if (/\bapply\s*\(?\s*from\b/.test(text)) result.blockers.push(`Gradle ${path}: script plugins require full validation`);
      // Step 2 of #68 follows these; until then an unfollowed edge must not read as "nothing affected".
      if (/\bproject\s*\(|\bprojects\s*\.|\bevaluationDependsOn\b/.test(text)) {
        result.blockers.push(`Gradle ${path}: cross-project dependencies are not followed yet; full validation required`);
      }
    }
  }

  const members = new Map<GradleProject, string[]>();
  const resources = new Map<GradleProject, string[]>();
  const outside = new Set<string>();
  for (const file of context.files) {
    const project = owningProject(projects, file);
    if (JVM_SOURCE.test(file)) {
      if (/^(?:buildSrc|build-logic)\//.test(file)) continue;
      if (!/\.(?:java|kt)$/.test(file) || !inProject(project, "src/(?:main|test)/(?:java|kotlin)/").test(file)) {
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
  for (const project of projects) {
    const sources = members.get(project) ?? [];
    const anchor = sources[0];
    if (!anchor) continue;
    for (const file of sources.slice(1)) result.edges.push({ from: anchor, to: file, kind: "import" }, { from: file, to: anchor, kind: "import" });
    for (const file of resources.get(project) ?? []) result.edges.push({ from: anchor, to: file, kind: "asset" });
  }

  if (!result.sourcePaths.length) result.blockers.push("Gradle build contains no Java or Kotlin sources");
  return result;
}

/** Not registered in REPOSITORY_ADAPTERS yet: that is step 4 of #68, after dependencies and commands. */
export const gradleAdapter: RepositoryAdapter = {
  id: "gradle", version: "1", kind: "language",
  detect: ({ files }) => SETTINGS_FILES.some(file => files.includes(file)) && files.some(file => /\.(?:java|kt)$/.test(file)),
  analyze: analyzeGradle,
};
