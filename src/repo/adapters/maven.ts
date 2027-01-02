import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { contribution, namesPathInside, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

interface Coordinates { groupId: string; artifactId: string; version?: string; }
/** `managed`: declared in `<dependencyManagement>`, which sets versions but adds no dependency by itself. */
interface Dependency extends Coordinates { managed: boolean; }
interface Pom {
  path: string;
  dir: string;
  /** The POM without comments, its module list, parent and links, which name directories but compile nothing. */
  buildText: string;
  groupId?: string;
  artifactId?: string;
  version?: string;
  packaging?: string;
  parent?: Coordinates & { relativePath?: string };
  dependencies: Dependency[];
  /** The POM's own `<properties>`, outside profiles (#89). */
  properties: Record<string, string>;
  /** Names a profile's `<properties>` defines: a profile may or may not be active, so these never resolve. */
  profileProperties: Set<string>;
  /** The module's Java main root relative to the repository, or undefined when it can't be resolved for certain. */
  mainRoot?: string;
  /** Every `<sourceDirectory>` the POM declares, including those inside profiles. */
  declaredMainRoots: string[];
  /** Whether a `<sourceDirectory>` sits inside a profile, which may or may not be active. */
  profileMainRoot: boolean;
  /** The module's Java test root relative to the repository, or undefined when it can't be resolved for certain. */
  testRoot?: string;
  /** Every `<testSourceDirectory>` the POM declares, including those inside profiles. */
  declaredTestRoots: string[];
  /** Whether a `<testSourceDirectory>` sits inside a profile, which may or may not be active. */
  profileTestRoot: boolean;
  /** Unadorned elements declared directly under the project's own `<build>`. */
  projectBuildElements: Set<string>;
  /** Roots build-helper-maven-plugin's `add-source` and `add-test-source` add, read from the POM (#89). */
  helperMainRoots: string[];
  helperTestRoots: string[];
  /** Whether the POM configures build-helper-maven-plugin in a way not read above (a profile, pluginManagement,
   * a directory-adding goal other than add-source/add-test-source, an unresolvable path), so it may add any
   * folder, resources included, as a source root. */
  buildHelper: boolean;
}

const DEFAULT_MAIN_ROOT = "src/main/java";
const DEFAULT_TEST_ROOT = "src/test/java";

/**
 * Resolves one declared source root to a repository path. Only a plain relative path inside the module
 * resolves, optionally written from `${project.basedir}` or `${basedir}` (Maven's own defaults are); another
 * `${property}`, an absolute path or a path leaving the module doesn't, so the caller falls back. Never guess (#163).
 */
function resolveRoot(dir: string, declared: string): string | undefined {
  const root = declared.replace(/^\$\{(?:project\.)?basedir\}(?:\/|$)/, "");
  if (!root || root.includes("${") || root.startsWith("/") || /^[A-Za-z]:/.test(root) || root.includes("\\")) return undefined;
  const local = posix.normalize(root).replace(/\/+$/, "");
  if (local === "." || local === ".." || local.startsWith("../")) return undefined;
  return dir ? `${dir}/${local}` : local;
}

/** A `<sourceDirectory>` or `<testSourceDirectory>`: several declarations (a profile can override the root) don't resolve. */
function resolveDeclaredRoot(dir: string, declared: string[], fallback: string): string | undefined {
  const roots = [...new Set(declared)];
  if (roots.length > 1) return undefined;
  return resolveRoot(dir, roots[0] ?? fallback);
}

/** build-helper-maven-plugin goals that add no source or resource directory. */
const BUILD_HELPER_INERT_GOALS = new Set([
  "parse-version", "regex-property", "regex-properties", "timestamp-property", "bsh-property", "maven-version",
  "reserve-network-port", "released-version", "attach-artifact", "cpu-count", "uptodate-property",
  "uptodate-properties", "rootlocation", "local-ip", "hostname", "remove-project-artifact",
]);

/**
 * The roots build-helper-maven-plugin adds through `add-source` and `add-test-source` executions in the
 * module's own `<build><plugins>` (#89: `src/it/java`). Undefined when the plugin is configured in a way
 * this static read can't follow: inside a profile or `pluginManagement`, a directory-adding goal other than
 * those two (`add-resource`, ...), an execution without its own `<sources>`, or a path that doesn't resolve.
 */
function buildHelperRoots(xml: string, dir: string): { main: string[]; test: string[] } | undefined {
  const name = "build-helper-maven-plugin";
  const configured = (text: string) => tags(text, "plugin").filter(block => first(block, "artifactId") === name
    && /<(?:executions|configuration)\b[^>]*>/.test(block));
  const plain = xml.replace(/<(profiles|pluginManagement)\b[^>]*>[\s\S]*?<\/\1>/g, "");
  const plugins = configured(plain);
  if (plugins.length !== configured(xml).length) return undefined;
  const roots = { main: [] as string[], test: [] as string[] };
  for (const plugin of plugins) {
    const executions = tags(plugin, "execution");
    // Configuration outside the executions would apply to each of them; keep that case conservative.
    if (tags(plugin.replace(/<executions\b[^>]*>[\s\S]*?<\/executions>/g, ""), "source").length) return undefined;
    for (const execution of executions) {
      for (const goal of tags(execution, "goal")) {
        if (BUILD_HELPER_INERT_GOALS.has(goal)) continue;
        if (goal !== "add-source" && goal !== "add-test-source") return undefined;
        const sources = tags(execution, "source");
        if (!sources.length) return undefined;
        for (const source of sources) {
          const root = resolveRoot(dir, source);
          if (root === undefined) return undefined;
          roots[goal === "add-source" ? "main" : "test"].push(root);
        }
      }
    }
  }
  return roots;
}

function tags(xml: string, name: string): string[] {
  const re = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "g");
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) out.push((match[1] ?? "").trim());
  return out;
}

function first(xml: string, name: string): string | undefined { return tags(xml, name)[0]; }

/** Verify that an inherited declaration is a model field, not a same-named plugin parameter. */
function projectBuildElements(xml: string): Set<string> {
  if (/<!DOCTYPE\b/.test(xml)) return new Set();
  const elements = new Set<string>();
  const parents: string[] = [];
  for (const [tag, closing, name] of xml.matchAll(/<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w.:-]+)(?:[^<>"']|"[^"]*"|'[^']*')*>/g)) {
    if (!name) continue;
    if (closing) {
      if (parents.pop() !== name) return new Set();
    } else if (!tag.endsWith("/>")) {
      if (parents.length === 2 && parents[0] === "project" && parents[1] === "build" && /^<\w+\s*>$/.test(tag)) elements.add(name);
      parents.push(name);
    }
  }
  return parents.length ? new Set() : elements;
}

/** The child elements of `<properties>` blocks: `<library.name>library</library.name>`. */
function propertyEntries(xml: string): Array<[string, string]> {
  return tags(xml, "properties").flatMap(block => [...block.matchAll(/<([A-Za-z_][\w.-]*)\b[^>]*>([\s\S]*?)<\/\1>/g)].map(match => [match[1]!, match[2]!.trim()] as [string, string]));
}

/** `-Dname=value` and `-D name=value` entries of `.mvn/maven.config`, which Maven adds to every build (#89). */
export function mavenConfigProperties(source: string): Record<string, string> {
  const properties: Record<string, string> = {};
  const tokens = source.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const entry = token === "-D" ? tokens[++i] : token.startsWith("-D") ? token.slice(2) : undefined;
    const match = entry === undefined ? null : /^([^=]+)=(.*)$/.exec(entry);
    if (match) properties[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return properties;
}

/** Drops `<!-- ... -->` comments in one left-to-right pass. An unterminated comment is kept, as before. */
function stripXmlComments(source: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const start = source.indexOf("<!--", i);
    if (start === -1) return out + source.slice(i);
    const end = source.indexOf("-->", start + 4);
    if (end === -1) return out + source.slice(start);
    out += source.slice(i, start);
    i = end + 3;
  }
}

/** Whether the POM in `dir` declares, or could declare, a reactor module at or under the `target` directory. */
export function mavenPomDeclaresModuleUnder(target: string, dir: string, source: string): boolean {
  return tags(stripXmlComments(source), "module").some(module => {
    // Maven can interpolate a property or decode XML text before resolving the path.
    if (/\$\{|[<&]/.test(module)) return true;
    return contained(target, resolve(dir, module.replace(/\\/g, "/")));
  });
}

function parsePom(path: string, source: string): Pom {
  // Commented-out elements are not part of the model: an old <artifactId> in a comment must not
  // become the module's identity.
  const xml = stripXmlComments(source);
  const dir = posix.dirname(path) === "." ? "" : posix.dirname(path);
  const parent = first(xml, "parent");
  const own = xml.replace(/<parent\b[^>]*>[\s\S]*?<\/parent>/, "");
  // Nested plugin/dependency coordinates are not the project's own identity. In
  // particular, a dependency's ${project.groupId} must not shadow an inherited ID.
  const identity = own.replace(/<(dependencies|dependencyManagement|build|profiles|reporting|properties)\b[^>]*>[\s\S]*?<\/\1>/g, "");
  // A profile's <sourceDirectory> or <testSourceDirectory> applies only when that profile is active, which
  // this static adapter can't tell, so such a POM falls back.
  const withoutProfiles = xml.replace(/<profiles\b[^>]*>[\s\S]*?<\/profiles>/g, "");
  const declaredTestRoots = tags(xml, "testSourceDirectory");
  const profileTestRoot = declaredTestRoots.length !== tags(withoutProfiles, "testSourceDirectory").length;
  const declaredMainRoots = tags(xml, "sourceDirectory");
  const profileMainRoot = declaredMainRoots.length !== tags(withoutProfiles, "sourceDirectory").length;
  const helper = xml.includes("build-helper-maven-plugin") ? buildHelperRoots(xml, dir) : { main: [], test: [] };
  // A self-closing <dependencyManagement/> has no closing tag of its own, so it must not open a match.
  const management = /<dependencyManagement(?:\s[^>]*[^/>])?>[\s\S]*?<\/dependencyManagement>/g;
  const parseDependencies = (text: string, managed: boolean): Dependency[] => tags(text, "dependency")
    .map(value => ({ groupId: first(value, "groupId") ?? "", artifactId: first(value, "artifactId") ?? "", managed }))
    .filter(value => value.artifactId);
  const dependencies = [
    ...parseDependencies(xml.replace(management, ""), false),
    ...parseDependencies((xml.match(management) ?? []).join(""), true),
  ];
  // Model properties (#89). Plugin configuration can hold its own `<properties>` (Surefire's), which are not
  // model properties, so <build> and <reporting> are left out; a profile's are recorded as never resolving.
  const modelXml = withoutProfiles.replace(/<(build|reporting)\b[^>]*>[\s\S]*?<\/\1>/g, "");
  const profileXml = tags(xml, "profiles").map(block => block.replace(/<(build|reporting)\b[^>]*>[\s\S]*?<\/\1>/g, "")).join("");
  return {
    path, dir,
    buildText: own.replace(/<(modules|scm|url|distributionManagement)\b[^>]*>[\s\S]*?<\/\1>/g, ""),
    groupId: first(identity, "groupId") ?? first(parent ?? "", "groupId"),
    artifactId: first(identity, "artifactId"),
    version: first(identity, "version") ?? first(parent ?? "", "version"),
    packaging: first(identity, "packaging"),
    parent: parent === undefined ? undefined : {
      groupId: first(parent, "groupId") ?? "", artifactId: first(parent, "artifactId") ?? "", version: first(parent, "version"),
      relativePath: first(parent, "relativePath") ?? (/<relativePath\s*\/\s*>/.test(parent) ? "" : undefined),
    },
    dependencies,
    properties: Object.fromEntries(propertyEntries(modelXml)),
    profileProperties: new Set(propertyEntries(profileXml).map(([name]) => name)),
    mainRoot: profileMainRoot ? undefined : resolveDeclaredRoot(dir, declaredMainRoots, DEFAULT_MAIN_ROOT),
    declaredMainRoots, profileMainRoot,
    testRoot: profileTestRoot ? undefined : resolveDeclaredRoot(dir, declaredTestRoots, DEFAULT_TEST_ROOT),
    declaredTestRoots, profileTestRoot,
    projectBuildElements: declaredMainRoots.length || declaredTestRoots.length ? projectBuildElements(xml) : new Set(),
    helperMainRoots: helper?.main ?? [],
    helperTestRoots: helper?.test ?? [],
    buildHelper: helper === undefined,
  };
}

function under(dir: string, path: string): boolean { return !dir || path === dir || path.startsWith(dir + "/"); }
function owningPom(poms: Pom[], file: string): Pom | undefined {
  return poms.filter(pom => under(pom.dir, file)).sort((a, b) => b.dir.length - a.dir.length)[0];
}
/**
 * Surefire's default includes (Test*, *Test, *Tests, *TestCase) and Failsafe's (IT*, *IT, *ITCase), under the
 * module's Java test root or src/test/kotlin.
 */
function isTest(pom: Pom, path: string): boolean {
  const roots = [pom.testRoot!, pom.dir ? `${pom.dir}/src/test/kotlin` : "src/test/kotlin", ...pom.helperTestRoots];
  return roots.some(root => path.startsWith(root + "/")) &&
    /^(?:Test.*|IT.*|.*(?:Test|Tests|TestCase|IT|ITCase))\.(?:java|kt)$/.test(posix.basename(path));
}

function contained(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function cachedMavenParent(repository: string, parent: Coordinates): Pom | null | undefined {
  const { groupId, artifactId, version } = parent;
  if (!/^[\w-]+(?:\.[\w-]+)*$/.test(groupId) || !/^[\w-][\w.-]*$/.test(artifactId)
    || !version || !/^[\w-][\w.+-]*$/.test(version) || /-SNAPSHOT$/i.test(version)) return undefined;
  try {
    const root = realpathSync.native(repository);
    const file = realpathSync.native(join(root, ...groupId.split("."), artifactId, version, `${artifactId}-${version}.pom`));
    if (!contained(root, file) || !statSync(file).isFile()) return null;
    const xml = stripXmlComments(readFileSync(file, "utf8"));
    if (!/<project\b[^>]*>[\s\S]*<\/project>\s*$/.test(xml) || /<!|<\/?[\w.-]+:/.test(xml) || first(xml, "packaging") !== "pom") return null;
    const pom = parsePom(`${groupId}:${artifactId}:${version}`, xml);
    return pom.groupId === groupId && pom.artifactId === artifactId && pom.version === version ? pom : null;
  } catch { return undefined; }
}

function usesDefaultMavenRepository(settingsPath: string): boolean {
  try {
    const settings = stripXmlComments(readFileSync(settingsPath, "utf8")).trim().replace(/^<\?xml\s[^?]*\?>\s*/, "");
    if (!/^<settings(?:\s[^<>]*)?(?:\/>|>[\s\S]*<\/settings>)$/.test(settings)) return false;
    const stack: string[] = [];
    let rootSeen = false;
    for (const token of settings.match(/<[^>]*>|[^<]+|</g) ?? []) {
      if (!token.startsWith("<")) {
        if (!stack.length && token.trim()) return false;
        continue;
      }
      const tag = /^<(\/?)([\w.-]+)(?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*(\/?)>$/.exec(token);
      if (!tag || tag[2] === "localRepository") return false;
      if (tag[1]) {
        if (tag[3] || stack.pop() !== tag[2]) return false;
      } else {
        if (!stack.length) {
          if (rootSeen || tag[2] !== "settings") return false;
          rootSeen = true;
        }
        if (!tag[3]) stack.push(tag[2]!);
      }
    }
    return stack.length === 0;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

export function analyzeMaven(context: AdapterContext, userHome = homedir()): AdapterContribution {
  const result = contribution(mavenAdapter);
  const poms = context.files.filter(file => file === "pom.xml" || file.endsWith("/pom.xml"))
    .map(path => parsePom(path, readFileSync(context.repoPath + "/" + path, "utf8")));
  if (!poms.length) { result.blockers.push("Maven analysis found no pom.xml"); return result; }
  const byGA = new Map(poms.filter(pom => pom.artifactId).map(pom => [`${pom.groupId ?? ""}:${pom.artifactId}`, pom]));
  const byArtifact = new Map(poms.filter(pom => pom.artifactId).map(pom => [pom.artifactId!, pom]));
  const findPom = (coordinates: Coordinates) => byGA.get(`${coordinates.groupId}:${coordinates.artifactId}`) ?? byArtifact.get(coordinates.artifactId);
  const configPath = ".mvn/maven.config";
  const config = context.files.includes(configPath) ? readFileSync(join(context.repoPath, configPath), "utf8") : "";
  const userProperties = mavenConfigProperties(config);
  const repoOverride = userProperties["maven.repo.local"];
  const mavenHome = join(userHome, ".m2");
  const settingsFlag = /(?:^|\s)(?:-s|--settings|-gs|--global-settings)(?:\s|=)/;
  const customSettings = settingsFlag.test(config);
  const conflictingEnvironment = [process.env.MAVEN_ARGS, process.env.MAVEN_OPTS, process.env.JAVA_TOOL_OPTIONS, process.env.JDK_JAVA_OPTIONS]
    .some(value => value && (/maven\.repo\.local|user\.home/.test(value) || settingsFlag.test(value)));
  // A committed -D setting identifies the repository for this invocation. With the default layout, a
  // settings file can redirect reads, so do not guess its effective repository.
  const localRepository = conflictingEnvironment || repoOverride?.includes("${")
    ? undefined : repoOverride ? resolve(context.repoPath, repoOverride)
      : customSettings || !usesDefaultMavenRepository(join(mavenHome, "settings.xml")) ? undefined : join(mavenHome, "repository");
  const cached = new Map<string, Pom | null | undefined>();
  const externalPoms = new Set<Pom>();
  // A POM-only aggregator does not supply compiled classes to an inheriting module.
  const reactorGroups = new Set(poms.filter(pom => pom.packaging !== "pom").map(pom => pom.groupId).filter((group): group is string => Boolean(group)));
  const localPoms = new Set(poms);
  const pomsByPath = new Map(poms.map(pom => [resolve(context.repoPath, pom.path), pom]));
  const lineageByPom = new Map<Pom, Pom[]>();
  for (const pom of poms) {
    const lineage = [pom];
    for (let child = pom; child.parent;) {
      const ref = child.parent;
      const fromCheckout = localPoms.has(child) && ref.relativePath !== "";
      const relativeParent = resolve(context.repoPath, child.dir, ref.relativePath ?? "../pom.xml");
      const outside = fromCheckout && !contained(context.repoPath, relativeParent)
        && (ref.relativePath !== undefined || existsSync(relativeParent));
      const nearby = fromCheckout && !outside ? pomsByPath.get(relativeParent) ?? pomsByPath.get(join(relativeParent, "pom.xml")) : undefined;
      const matches = (candidate: Pom | undefined): candidate is Pom => candidate?.groupId === ref.groupId
        && candidate.artifactId === ref.artifactId && (!ref.version || candidate.version === ref.version);
      const reactorParent = fromCheckout && !outside ? byGA.get(`${ref.groupId}:${ref.artifactId}`) : undefined;
      let parent = matches(nearby) ? nearby : matches(reactorParent) ? reactorParent : undefined;
      if (!parent) {
        const coordinates = `${ref.groupId}:${ref.artifactId}:${ref.version ?? ""}`;
        if (localRepository && !outside && !cached.has(coordinates)) cached.set(coordinates, cachedMavenParent(localRepository, ref));
        const candidate = outside ? undefined : cached.get(coordinates);
        (context.profile.mavenExternalParents ??= []).push({
          pom: pom.path, coordinates, status: candidate ? "read" : candidate === null ? "invalid" : "missing",
        });
        if (candidate === null) {
          result.blockers.push(`Maven ${pom.path}: invalid cached external parent POM requires full validation`);
          break;
        }
        if (!candidate) {
          if ([...reactorGroups].some(group => group === ref.groupId || group.startsWith(`${ref.groupId}.`) || ref.groupId.startsWith(`${group}.`))) {
            result.blockers.push(`Maven ${pom.path}: missing external parent POM shares a reactor group; full validation required`);
          }
          break;
        }
        externalPoms.add(candidate);
        parent = candidate;
      }
      if (lineage.includes(parent)) {
        result.blockers.push(`Maven ${pom.path}: cyclic parent POM inheritance requires full validation`);
        break;
      }
      lineage.push(parent);
      child = parent;
    }
    lineageByPom.set(pom, lineage);
  }
  const members = new Map<Pom, string[]>();
  const resources = new Map<Pom, string[]>();
  const anchors = new Map<Pom, string>();
  const strays: Pom[] = [];

  // Maven inherits the nearest declaration before translating paths against the child's base directory.
  for (const pom of poms) {
    for (const [root, declared, profile, element, fallback] of [
      ["testRoot", "declaredTestRoots", "profileTestRoot", "testSourceDirectory", DEFAULT_TEST_ROOT],
      ["mainRoot", "declaredMainRoots", "profileMainRoot", "sourceDirectory", DEFAULT_MAIN_ROOT],
    ] as const) {
      if (pom[declared].length) continue;
      const ancestor = lineageByPom.get(pom)!.slice(1).find(parent => parent[declared].length);
      if (!ancestor) continue;
      const roots = ancestor[declared];
      if (!ancestor[profile] && resolveDeclaredRoot("", roots, fallback) === fallback) continue;
      const value = roots[0]!;
      pom[root] = localPoms.has(ancestor) && !ancestor[profile] && ancestor.projectBuildElements.has(element)
        && roots.length === 1 && !/\$\{|[<>&]/.test(value) ? resolveRoot(pom.dir, value) : undefined;
    }
    if (lineageByPom.get(pom)!.some(ancestor => externalPoms.has(ancestor)
      && (ancestor.buildHelper || ancestor.helperMainRoots.length || ancestor.helperTestRoots.length))) {
      result.blockers.push(`Maven ${pom.path}: external parent configures additional source roots; full validation required`);
    }
  }

  // A child inherits every ancestor's <dependencies> (#89). Each ancestor's declarations are added
  // to the child as its own, a superset of Maven's effective model: dependencyManagement, plugin and
  // profile entries count too, so an edge may be extra but never missing. Coordinates are resolved in the
  // child's context, as Maven interpolates the effective model.
  const inherited = new Map(poms.map(pom => [pom, lineageByPom.get(pom)!.slice(1).flatMap(ancestor => ancestor.dependencies)]));

  // ${property} references in dependency coordinates (#89), resolved in the module's context as Maven
  // interpolates its effective model: `-D` entries of .mvn/maven.config first (user properties win), then
  // project.* and project.parent.*, then <properties> from the module up through its parents (the
  // nearest wins). A property any profile in the chain defines, and
  // env.* / settings.* values stay unresolved, and the caller falls back. `-D` flags passed on CI's own
  // command line can't be seen statically.
  const interpolate = (value: string, pom: Pom, depth = 0): string => {
    if (!value.includes("${") || depth > 10) return value;
    const builtins: Record<string, string | undefined> = {
      "project.groupId": pom.groupId, "pom.groupId": pom.groupId,
      "project.artifactId": pom.artifactId, "pom.artifactId": pom.artifactId,
      "project.version": pom.version, "pom.version": pom.version,
      "project.parent.groupId": pom.parent?.groupId, "project.parent.artifactId": pom.parent?.artifactId, "project.parent.version": pom.parent?.version,
    };
    const lookup = (name: string): string | undefined => {
      if (Object.hasOwn(userProperties, name)) return userProperties[name];
      if (builtins[name] !== undefined) return builtins[name];
      for (const ancestor of lineageByPom.get(pom)!) {
        if (ancestor.profileProperties.has(name)) return undefined;
        if (Object.hasOwn(ancestor.properties, name)) return ancestor.properties[name];
      }
      return undefined;
    };
    const next = value.replace(/\$\{([^}]+)\}/g, (reference, name: string) => lookup(name) ?? reference);
    return next === value ? value : interpolate(next, pom, depth + 1);
  };

  // Sources outside the recognised roots hide inputs and tests of their own module only (#552), so the blocker is
  // confined to that module's directory: a change there, or one that reaches the module or that it reaches through
  // its dependencies, still falls back. It stays repository-wide for a module at the repository root, for one
  // without recognised files (no edge leads to it, so its dependencies can't be followed), and when another
  // module may compile those files: a POM names a path in its directory, or adds source roots this read can't follow.
  const unreadableRoots = poms.some(pom => pom.buildHelper);
  const confinable = (pom: Pom) => pom.dir !== "" && anchors.has(pom) && !unreadableRoots
    && !poms.some(other => other !== pom && namesPathInside(other.buildText, pom.dir));

  for (const pom of poms) {
    if (pom.mainRoot === undefined || pom.testRoot === undefined) result.blockers.push(`Maven ${pom.path}: custom source roots require full validation`);

    const owned = context.files.filter(file => owningPom(poms, file) === pom);
    // Declared roots (#89): <sourceDirectory>, <testSourceDirectory> and build-helper's add-source/add-test-source.
    const roots = [pom.mainRoot, pom.testRoot, ...pom.helperMainRoots, ...pom.helperTestRoots].filter((root): root is string => root !== undefined);
    const sources = owned.filter(file => /\.(?:java|kt)$/.test(file) &&
      (/\/src\/(?:main|test)\/(?:java|kotlin)\//.test("/" + file) || roots.some(root => file.startsWith(root + "/"))));
    const sourceSet = new Set(sources);
    const assets = owned.filter(file => /\/src\/(?:main|test)\/resources\//.test("/" + file) && !sourceSet.has(file));
    // Java or Kotlin outside every root DiffCI recognises may still be compiled and run by Maven: a test root
    // added by build-helper-maven-plugin, or one set by a parent POM outside the repository. Fail closed (#327).
    // Resources (archetype templates, compiler-test inputs) and the Maven wrapper's downloader are not sources,
    // unless build-helper-maven-plugin is configured: it can add a folder under resources as a source root.
    const known = new Set(sources);
    if (owned.some(file => /\.(?:java|kt)$/.test(file) && !known.has(file) &&
      (pom.buildHelper || !/\/src\/(?:main|test)\/resources\//.test("/" + file)) && !/(?:^|\/)\.mvn\//.test(file))) {
      strays.push(pom);
    }
    members.set(pom, sources);
    resources.set(pom, assets);
    const anchor = sources[0] ?? assets[0];
    if (anchor) anchors.set(pom, anchor);
    result.sourcePaths.push(...sources);
    result.assetPaths.push(...assets);
    for (const file of sources) {
      if (pom.testRoot !== undefined && isTest(pom, file)) { result.testFiles.push(file); result.testPackages[file] = pom.dir || "."; }
    }
  }
  for (const pom of strays) {
    const reason = `Maven ${pom.path}: Java sources outside the standard roots require full validation`;
    result.blockers.push(reason);
    if (confinable(pom)) (result.directoryBlockers ??= []).push({ directory: pom.dir, reason });
  }

  result.jvmProjects = Object.fromEntries(poms.map(pom => [pom.dir, anchors.get(pom) ?? ""]));

  // The nearest modules with files behind a module that has none: its sources are generated by the build,
  // or it only bundles dependencies. A module that depends on it still gets those dependencies in Maven.
  const behind = (pom: Pom, seen = new Set<Pom>()): string[] => {
    if (seen.has(pom)) return [];
    seen.add(pom);
    const anchor = anchors.get(pom);
    if (anchor) return [anchor];
    return [...pom.dependencies, ...(inherited.get(pom) ?? [])].filter(dependency => !dependency.managed).flatMap(dependency => {
      const target = findPom({ groupId: interpolate(dependency.groupId, pom), artifactId: interpolate(dependency.artifactId, pom) });
      return target ? behind(target, seen) : [];
    });
  };

  for (const pom of poms) {
    const anchor = anchors.get(pom);
    if (anchor) {
      for (const file of members.get(pom) ?? []) {
        if (file !== anchor) result.edges.push({ from: anchor, to: file, kind: "import" }, { from: file, to: anchor, kind: "import" });
      }
      // Resources are inputs to the entire module. Resource-only JARs also need an
      // anchor so changes can reach tests in modules that depend on them.
      for (const file of resources.get(pom) ?? []) {
        if (file !== anchor) result.edges.push({ from: anchor, to: file, kind: "asset" });
      }
    }
    for (const dependency of [...pom.dependencies, ...(inherited.get(pom) ?? [])]) {
      const groupId = interpolate(dependency.groupId, pom);
      const artifactId = interpolate(dependency.artifactId, pom);
      if (/\$\{/.test(groupId) || /\$\{/.test(artifactId)) {
        result.blockers.push(`Maven ${pom.path}: unresolved dependency coordinates require full validation`);
        continue;
      }
      const target = findPom({ groupId, artifactId });
      if (!anchor || !target || (dependency.managed && !anchors.has(target))) continue;
      for (const targetAnchor of behind(target)) {
        if (targetAnchor !== anchor) result.edges.push({ from: anchor, to: targetAnchor, kind: "import" });
      }
    }
  }
  if (!result.sourcePaths.length) result.blockers.push("Maven reactor contains no Java sources");
  return result;
}

export const mavenAdapter: RepositoryAdapter = {
  id: "maven", version: "9", kind: "language",
  detect: ({ files }) => files.includes("pom.xml") && files.some(file => file.endsWith(".java") || file.endsWith(".kt")),
  analyze: analyzeMaven,
};
