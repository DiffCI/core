import { extname, posix } from "node:path";
import { isGoDiscoveryIgnoredPath } from "./adapters/go.js";
import { djangoSettingsImpact } from "./django-settings.js";
import { outsideRustPackages } from "./adapters/rust.js";
import { inVuePackage } from "./vue-scope.js";
import type { ChangedFile, GitDelta } from "../git/types.js";
import type { DependencyEdge, DependencyGraph, DependencyGraphNode, DependencyGraphResult, DependentsOptions, EntryPoint, RepositoryProfile, UnresolvedDependency } from "./types.js";
import { impactReasonSource, type ChangedImpact, type EntryPointImpact, type ImpactEvidence, type ImpactEvidencePath, type ImpactReason, type ImpactResult, type ImpactRiskSignal, type TestImpact } from "./impact-types.js";
import { COMPUTED_SPECIFIER_REASON, explainUnsafeConfidenceForDelta, PYTHON_COMPUTED_IMPORT_REASON, refineConfidenceForDelta, relevantScopedAdapterBlockers, SPAWNED_ENTRY_REASON, UNPARSED_FILE_REASON } from "./graph.js";
import { READABLE_COMPONENT } from "./component-scripts.js";
import { routeDependents } from "./sveltekit.js";
import { mayReadGitignore } from "./gitignore.js";
import { repositoryLayout, UNKNOWN_REPOSITORY_LAYOUT, type RepositoryLayout } from "./layout.js";
import { DEFAULT_TEST_FILE_MATCHER, matchesGlob as matchesTestGlob, testDiscoveryErrors, testFileMatcherForProfile } from "./test-discovery.js";
import { resolveTestFixtureOwners } from "./test-fixture-ownership.js";
import { goFilesTestsMayRun, mayListGoRepository } from "./adapters/go-root-listing.js";
import { MAX_SEARCH_BYTES, compilerConfigNames, contentNamesPath, directoryWalkers, DIRECTING_EXTENSIONS, helperDirectoryChanges, infrastructureRole, isAgentConfigurationPath, isDatabaseDefinitionPath, isComposeConfigFile, isEnvironmentSettingsFile, listsDirectories, loadsWithoutNaming, isImplicitlyLoadedFile, isWorkerConfig, readsFiles, repositoryListing, sourceTextReaders, referencePattern, referenceTokens, resolveFileReferences, suiteMayRunWorkers, testReachableWorkspaceScripts, testScriptClosure, testScriptPrograms, type TurboTasks, type WorkspaceScripts } from "./file-references.js";
import { nestedPackageScripts, workflowFeedsTests, type PackageScripts } from "./workflow-test-steps.js";
import { modelTestScriptUniverse, type ScriptUniverse } from "./script-universe.js";
import { compiledProjects, type CompiledProject } from "./compiled-projects.js";
import { isPlaywrightSpec, nextAppRoute, routeMatches, visitedRoutes } from "./route-visits.js";
import { callReach } from "./call-reach.js";
import { exportLevelReach, wholeModuleReachers } from "./export-reach.js";
import { platformFilePattern } from "./platform-suffixes.js";
import { namesAnyKey, readDispatchRegistry, specifierCandidates, usesWholeRegistry, type DispatchRegistry } from "./dispatch-registry.js";
import { LOCKFILE } from "./lockfiles.js";
import { denoVersionUse, isDenoGlobalFile } from "./deno.js";
import { binNames, commandUse, EXECUTABLE_OWNERS, findPackageUse, packageUseMatcher, pnpmHoistsPublicly } from "./package-uses.js";
import { pnpmInstalledManifests } from "./pnpm-lockfile.js";
import { aliasOnlyPaths, runnerSetupFiles, scopedConfigDirectory, type SetupOwner } from "./runner-setup-files.js";

const SOURCE_EXTENSIONS = new Set([".ts",".tsx",".js",".jsx",".mjs",".cjs",".mts",".cts",".vue",".go",".java",".kt"]);
const ASSET_EXTENSIONS = new Set([".css",".scss",".sass",".less",".json",".jsonc",".yml",".yaml",".svg",".png",".jpg",".jpeg",".gif",".webp",".ico",".bmp",".woff",".woff2",".ttf",".otf",".eot",".wasm",".md",".adoc",".asciidoc",".txt"]);
const NEXT_ENTRY_NAMES = new Set(["page","layout","route","api","loading","error","template","not-found","middleware","generatemetadata","generatestaticparams"]);

// Lockfiles are reported by the lockfile rule; resolving their readers would only repeat it.
function isLockfile(filePath: string): boolean { return LOCKFILE.test(posix.basename(filePath)); }
function isSourceFilePath(filePath: string): boolean { return SOURCE_EXTENSIONS.has(extname(filePath).toLowerCase()); }
/** JavaScript and TypeScript code, which a tool can load by name (failToolLoadedOrphan). */
const JS_TS_CODE = /\.[cm]?[jt]sx?$/;
/**
 * The directory of the built Sphinx site that holds `path` (#561): the outermost one with both files every
 * Sphinx HTML build writes. A site at the repository root is not recognised, since it would hold everything.
 */
function sphinxSiteOf(path: string, repositoryFiles: ReadonlySet<string> | undefined): string | undefined {
  if (!repositoryFiles) return undefined;
  const parts = path.split("/");
  for (let depth = 1; depth < parts.length; depth++) {
    const dir = parts.slice(0, depth).join("/");
    if (repositoryFiles.has(`${dir}/objects.inv`) && repositoryFiles.has(`${dir}/searchindex.js`)) return dir;
  }
  return undefined;
}

/**
 * Whether Python source names one of the site's changed pages: its path, or its basename beside a string that
 * ends in the site's directory (`os.path.join(ROOT, "docs", "index.html")`). A basename alone is not enough:
 * every site has an `index.html`, and so do most web servers and URLs.
 */
function sitePageNamer(pages: ReadonlyArray<{ path: string; site: string }>): (content: string) => boolean {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const paths = referencePattern(pages.map(({ path }) => ({ value: path, bare: false })));
  const names = referencePattern(pages.map(({ path }) => ({ value: posix.basename(path), bare: false })));
  const sites = [...new Set(pages.map(({ site }) => escape(posix.basename(site))))].join("|");
  const directory = new RegExp(`["'](?:[^"'\\s:]*/)?(?:${sites})/?["']`);
  return (content) => paths.test(content) || (directory.test(content) && names.test(content));
}

/** Python source a Python computed import can load (#461). */
const PYTHON_SOURCE = /\.py[iw]?$/i;
/** Files Python can import straight from a directory: source, bytecode and compiled extensions. */
const PYTHON_IMPORTABLE = /\.(?:py[iwcd]?|so|dll|dylib)$/i;
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
/** `karma.conf.js`, `ava.config.mjs`, `.c8rc.js`, `.mocharc.cjs`: names a tool looks for, not a module. */
const TOOL_LOADED_NAME = /(?:\.(?:config|conf)\.[cm]?[jt]sx?|^\.[^/]*rc\.[cm]?[jt]s)$/;
function isAssetFilePath(filePath: string): boolean { return ASSET_EXTENSIONS.has(extname(filePath).toLowerCase()); }
/**
 * Generated documentation an app serves or renders, committed to the repository: `apps/<app>/public/llms.txt`
 * (and `llms-full.txt` or another `llms-*.txt`), and an OpenAPI document anywhere in an app
 * (`apps/api-reference/specs/admin/openapi.full.yaml`). None is an input a test reads by default. A test or
 * source reader still selects normally; only an unreferenced document may be outside the suite. Keep this
 * deliberately narrower than every `public/` asset: images and generic static files can affect visual or
 * route tests without being named (#389, #419, Medusa).
 */
function isAppPublicLlmDocument(filePath: string): boolean {
  const parts = filePath.split("/");
  const appIndex = parts.lastIndexOf("apps");
  if (appIndex < 0 || parts.length < appIndex + 3) return false;
  const base = parts[parts.length - 1]!;
  if (/^openapi(?:[.-][\w.-]+)?\.(?:ya?ml|json)$/.test(base)) return !parts.slice(appIndex + 2, -1).includes("node_modules");
  const publicIndex = parts.lastIndexOf("public");
  return publicIndex === appIndex + 2 && publicIndex === parts.length - 2 && /^llms(?:-[\w-]+)?\.txt$/.test(base);
}
/**
 * A changelog note of a project that builds its changelog with Calens (restic, ownCloud): prose named after an
 * issue, often with no extension (`changelog/unreleased/5069`, `changelog/0.10.0_2020-09-19/issue-1570`). Its
 * readers are still searched; only finding none is an answer here and not a gap (#624). Any other file in such
 * a folder stays unknown.
 */
const CHANGELOG_NOTE = /^changelogs?\/(?:unreleased|v?\d+\.\d[^/]*)\/[^/.]+$/i;
function isGoReaderFile(filePath: string): boolean { return filePath.endsWith(".go"); }
/**
 * Reads a go reader's references without its import clauses: an import names the package, not any
 * directory inside it, and counting `example.com/project/p` as a reference to a changed `p/...`
 * path would disqualify every sibling package's package-owned testdata route (2026-11-09, review of
 * #85). String literals and call arguments — where a testdata read actually appears — are kept.
 */
function goReaderReferences(content: string): string {
  return content
    .replace(/^[ \t]*import[ \t]+[^(){}[\]\n]*\n/gm, "")
    .replace(/^[ \t]*import[ \t]*\([^)]*\)[ \t]*(?:\/\/[^\n]*)?\n/gm, "");
}
/** Vitest's default `typecheck.include`: tests whose outcome is the type checker's. */
const TYPE_TEST_FILE = /\.(?:test|spec)-d\.[cm]?[jt]sx?$/;
/** tstyche type tests, which type-check whatever they import. */
const TYPE_CHECK_TEST_FILE = /\.tst\.[cm]?[jt]sx?$/;
// "Is this a test?" is answered by the profile's test patterns (src/repo/test-discovery.ts) - one shared
// definition with analyzer discovery and graph node flags. Module-level helpers receive it explicitly.
type IsTestFile = (filePath: string) => boolean;
// Phase 01 follow-up (2026-08-26): "is this auxiliary code?" and "is this documentation?" are answered
// from the repository's own discovered layout (src/repo/layout.ts), not from DiffCI's directory names.
// These previously read `startsWith("scripts/") || startsWith("ops/")` and `startsWith("docs/")`, which
// classified nothing in a repository organised any other way and could never fire in one without those
// exact directories.
function isScriptFile(filePath: string, layout: RepositoryLayout): boolean { return layout.isScriptPath(filePath); }
function isDocumentationFile(filePath: string, layout: RepositoryLayout): boolean { return layout.isDocumentationPath(filePath); }
/** Git hook and commit tooling loaded by conventional root names. */
function isGitHookSettingsFile(filePath: string): boolean {
  const base = posix.basename(filePath);
  return filePath.startsWith(".husky/") || [
    "lefthook.yml", ".lefthook.yml", ".lintstagedrc", ".lintstagedrc.json", "lint-staged.config.js",
    ".commitlintrc", ".commitlintrc.json", "commitlint.config.js",
  ].includes(base);
}

/**
 * What a tool configuration file controls, when that is worth naming in the fallback reason
 * (issue #142). A change to one of these falls back to the full suite either way; "Unknown changed
 * file" made a deliberate decision read like a gap in DiffCI. Returns undefined for the files that
 * stay under the general configuration sentence.
 */
function toolConfigurationSubject(filePath: string): string | undefined {
  const base = posix.basename(filePath);
  if (isEnvironmentSettingsFile(filePath)) return "environment settings";
  if (base === ".browserslistrc") return "browser targets";
  if (base === ".swcrc") return "compiler settings";
  if (isGitHookSettingsFile(filePath)) return "Git hook settings";
  if (base === ".nvmrc" || base === ".node-version") return "Node version";
  if (base === ".npmrc") return "package manager settings";
  if (/^\.yarn\/(?:releases|plugins)\//.test(filePath)) return "package manager";
  if (/^tsconfig\.[^/]+\.json$/.test(base) || /^jsconfig\.[^/]+\.json$/.test(base)) return "TypeScript configuration";
  if (base === ".mocharc" || base.startsWith(".mocharc.")) return "Mocha settings";
  if ([".ruby-version", ".java-version", ".go-version", "rust-toolchain", "rust-toolchain.toml", ".python-version", ".tool-versions", ".zigversion"].includes(base)
    || /^\.?mise(?:\.local)?\.toml$/.test(base)) return "tool versions";
  if (base === ".bun-version") return "Bun version";
  if (base === "turbo.json" || base === "nx.json" || base === "lerna.json") return "monorepo task runner";
  if (/^\.oxlintrc(?:\.[^/]+)?$/i.test(base) || /^oxlint\.config\./i.test(base)) return "Oxlint settings";
  return undefined;
}

// Name these settings only after reader resolution or the orphan-code check requires a full run.
function toolConfigurationReason(filePath: string, subject?: string): string | undefined {
  subject ??= toolConfigurationSubject(filePath);
  if (!subject) {
    const base = posix.basename(filePath);
    if ([".yarnrc.yml", ".yarnrc", "bunfig.toml", ".pnpmfile.cjs"].includes(base)) {
      subject = "package manager settings";
    } else if (/(?:^|\/)\.changeset\/config\.json$/.test(filePath)
      || /^\.releaserc(?:\.(?:json|ya?ml|[cm]?js|ts))?$/.test(base)
      || /^release\.config\.(?:[cm]?js|ts)$/.test(base)) {
      subject = "release tooling settings";
    } else if (/^(?:(?:\.github|\.gitlab)\/)?renovate\.json(?:c|5)?$/.test(filePath)
      || /^\.renovaterc(?:\.json(?:c|5)?)?$/.test(filePath)
      || /^\.github\/dependabot\.ya?ml$/.test(filePath)) {
      subject = "dependency update bot settings";
    } else if (base === "gradle.properties" || /(?:^|\/)\.mvn\/(?:jvm\.config|maven\.config|extensions\.xml)$/.test(filePath)) {
      subject = "JVM build settings";
    } else if ([".pre-commit-config.yaml", ".pre-commit-config.yml"].includes(base)) {
      subject = "Git hook settings";
    } else if (["uv.toml", "poetry.toml", "pdm.toml", "hatch.toml"].includes(base)) {
      subject = "Python packaging settings";
    } else if ([
      ".coveragerc", ".c8rc", ".c8rc.json", ".nycrc", ".nycrc.json", ".nycrc.yml",
      "codecov.yml", ".codecov.yml",
    ].includes(base)) {
      subject = "coverage settings";
    } else if ([
      "biome.json", "biome.jsonc",
      ".stylelintrc", ".stylelintrc.json", ".stylelintrc.yml", ".stylelintrc.yaml",
      ".stylelintrc.js", ".stylelintrc.mjs", ".stylelintrc.cjs", ".stylelintrc.ts",
      "stylelint.config.js", "stylelint.config.mjs", "stylelint.config.cjs", "stylelint.config.ts",
      "ruff.toml", ".ruff.toml", ".flake8",
      ".golangci.yml", ".golangci.yaml", ".golangci.toml", ".golangci.json",
      "pylintrc", ".pylintrc", "pylintrc.toml", ".pylintrc.toml",
    ].includes(base)) {
      subject = "lint settings";
    } else if (["mypy.ini", "pyrightconfig.json"].includes(base)) {
      subject = "type-check settings";
    } else if ([".editorconfig", ".gitattributes"].includes(base)) {
      subject = "text and line-ending settings";
    } else if (["CODEOWNERS", ".github/CODEOWNERS"].includes(filePath)) {
      subject = "code owners";
    } else if (filePath === ".gitmodules") {
      // Submodules change what is checked out, so this keeps the full run; only the reason is named.
      subject = "submodule settings";
    } else if (filePath === ".vscode/settings.json") {
      subject = "editor settings";
    }
  }
  return subject && `Tool configuration changed: ${subject} (${filePath}); full validation required`;
}

function isConfigFile(filePath: string): boolean {
  const CONFIG_FILE_NAMES = new Set(["package.json","tsconfig.json","tsconfig.base.json","tsconfig.build.json","jsconfig.json"]);
  const base = posix.basename(filePath);
  // Every lockfile in the shared pattern (issue #97); the old copy here lacked npm-shrinkwrap.json.
  if (LOCKFILE.test(base)) return true;
  if (["go.mod", "go.sum", "go.work", "go.work.sum"].includes(base)) return true;
  // A Zig package's build script and manifest (#456): build.zig is code that decides every test step.
  if (base === "build.zig" || base === "build.zig.zon") return true;
  // Blood manifests declare every package, dependency and the compiler version; package.lock pins fetched packages.
  if (base === "package.blood" || filePath === "workspace.blood" || filePath === "package.lock") return true;
  if (/^(?:vite|vue|nuxt)\.config\./.test(base)) return true;
  if (base === "angular.json") return true;
  if (CONFIG_FILE_NAMES.has(base)) return true;
  // The shared config pattern (git-diff.ts) already counts it, so it must not also be an unknown file (#341).
  if (base === ".dockerignore") return true;
  if (base.startsWith("next.config")) return true;
  if (base.startsWith("tailwind.config")) return true;
  if (base.startsWith("postcss.config")) return true;
  if (base.startsWith("eslint.config")) return true;
  if (base.startsWith(".eslintrc")) return true;
  if (base.startsWith("vitest.config") || base.startsWith("vitest.workspace") || base.startsWith("vitest.projects")) return true;
  if (base.startsWith("jest.config")) return true;
  if (base.startsWith("babel.config") || base.startsWith(".babelrc")) return true;
  if (base.startsWith("prettier.config")) return true;
  if (base.startsWith(".prettierrc")) return true;
  if (/^\.github\/(?:workflows|actions)\//.test(filePath)) return true;
  if (filePath.includes("/Dockerfile")) return true;
  if (isComposeConfigFile(filePath)) return true;
  if (filePath.startsWith("docker")) return true;
  return false;
}
// Only conventionally-loaded deployment definitions are global (src/repo/file-references.ts,
// infrastructureRole). Code, documentation and data under ops/ and its siblings are classified like
// the same files anywhere else (2026-10-21).
function isInfrastructureFile(filePath: string): boolean { return infrastructureRole(filePath) === "definition"; }
function isDatabaseFile(filePath: string): boolean { return isDatabaseDefinitionPath(filePath); }
/**
 * Next.js file-name conventions, applied ONLY to repositories that are Next.js applications.
 *
 * Phase 01 follow-up (2026-08-26): this took no layout argument and was called unconditionally, so
 * every repository got Next.js semantics for any file named `page`, `layout`, `route`, `error`,
 * `template` or `middleware`. Measured across the Phase 01 cohort it mislabelled files in five of
 * nine repositories - `unjs/h3` has seven, where `route` and `error` are HTTP concepts with nothing
 * to do with Next. The effect was conservative (entry points widen selection) but the plan asserted
 * something false about the repository, and a wrong reason is not made acceptable by a safe outcome.
 */
function classifyNextEntryPoint(filePath: string, layout: RepositoryLayout): EntryPoint["kind"] | undefined { if (!layout.isNextApp) return undefined; if (!isSourceFilePath(filePath)) return undefined; const base = posix.basename(filePath, extname(filePath)); const lower = base.toLowerCase(); if (lower === "page") return "next-page"; if (lower === "layout") return "next-layout"; if (lower === "route") return "next-route"; if (lower === "api" && filePath.includes("/api/")) return "next-api"; if (lower === "loading") return "next-loading"; if (lower === "error") return "next-error"; if (lower === "template") return "next-template"; if (lower === "not-found") return "next-error"; if (lower === "middleware") return "next-api"; return undefined; }
function allChangePaths(file: ChangedFile): string[] { return file.oldPath ? [file.path, file.oldPath] : [file.path]; }
/** The module an extensionless import of `path` names: `a/x.ts` -> `a/x`, `a/x/index.ts` -> `a/x`. */
function moduleKey(path: string): string { const stem = path.replace(/\.[^./]+$/, ""); return posix.basename(stem) === "index" ? posix.dirname(stem) : stem; }
/** `moduleKey` without a platform suffix: `a/index.native.ts` and `a/index.web.ts` are one module, as are
 * `a/size.native.ts`, `a/size.ts` and its declaration `a/size.d.ts`. */
function platformModuleKey(path: string, platformFile: RegExp): string {
  return moduleKey(path.replace(/\.d(\.[mc]?ts)$/, "$1").replace(platformFile, "$1"));
}
function nodeByPath(graph: DependencyGraph, path: string): DependencyGraphNode | undefined { return graph.nodes.find((n) => n.path === path); }
function hasNode(graph: DependencyGraph, path: string): boolean { return nodeByPath(graph, path) !== undefined; }
function isEntryPoint(profile: RepositoryProfile, path: string): EntryPoint | undefined { return profile.entryPoints.find((e) => e.path === path); }
function isPotentialNextEntryPoint(path: string, layout: RepositoryLayout): boolean { if (!layout.isNextApp) return false; if (!isSourceFilePath(path)) return false; const base = posix.basename(path, extname(path)).toLowerCase(); return NEXT_ENTRY_NAMES.has(base); }
function isNextLayoutProfile(layout: RepositoryLayout): boolean { return layout.isNextApp; }
function isNextLayoutEntry(layout: RepositoryLayout, filePath: string): boolean { if (!isNextLayoutProfile(layout)) return false; const base = posix.basename(filePath, extname(filePath)).toLowerCase(); return base === "layout"; }
function parentRouteDirectory(filePath: string): string | undefined { const idx = filePath.lastIndexOf("/"); if (idx <= 0) return undefined; return filePath.slice(0, idx); }
function isDescendantOf(parentDir: string, candidateFile: string): boolean { const parent = parentDir.endsWith("/") ? parentDir : `${parentDir}/`; return candidateFile.startsWith(parent); }
function collectDescendantEntryPoints(profile: RepositoryProfile, layout: RepositoryLayout, layoutPath: string): EntryPoint[] { const layoutDir = parentRouteDirectory(layoutPath); if (!layoutDir) return []; return profile.entryPoints.filter((ep) => { if (ep.path === layoutPath) return false; if (!isPotentialNextEntryPoint(ep.path, layout)) return false; return isDescendantOf(layoutDir, ep.path); }); }

/** How many dependent edges an evidence path may cross. */
const MAX_EVIDENCE_PATH_DEPTH = 12;
/** Searches kept per graph. Callers finish one starting file before the next, so a few are enough. */
const MAX_KEPT_SEARCHES = 8;

/**
 * One breadth-first search over dependents from a fixed starting file, resumed for each target. Evidence
 * needs a path from the same file to every test it selects; a new search per test repeated the whole walk
 * and never finished on a repository with 10,000 tests and 125 computed imports (#566). Pausing at the
 * target costs a single lookup no more than a search that stops there, and the first file to reach a node
 * is the same either way, so the paths are too.
 */
class DependentPathSearch {
  private readonly cameFrom = new Map<string, string | null>();
  private readonly queue: string[];
  private readonly depths = [0];
  private head = 0;

  constructor(private readonly graph: DependencyGraph, start: string) {
    this.cameFrom.set(start, null);
    this.queue = [start];
  }

  pathTo(target: string): string[] | undefined {
    while (!this.cameFrom.has(target) && this.head < this.queue.length) {
      const current = this.queue[this.head]!;
      const depth = this.depths[this.head]!;
      this.head++;
      if (depth >= MAX_EVIDENCE_PATH_DEPTH) continue;
      for (const next of this.graph.dependentsOf(current)) {
        if (this.cameFrom.has(next)) continue;
        this.cameFrom.set(next, current);
        this.queue.push(next);
        this.depths.push(depth + 1);
      }
    }
    if (!this.cameFrom.has(target)) return undefined;
    const path: string[] = [];
    for (let step: string | null | undefined = target; step; step = this.cameFrom.get(step)) path.push(step);
    return path.reverse();
  }
}

/** A graph does not change once built, so its searches live as long as it does. */
const dependentPathSearches = new WeakMap<DependencyGraph, Map<string, DependentPathSearch>>();
function dependentPathSearch(graph: DependencyGraph, start: string): DependentPathSearch {
  let searches = dependentPathSearches.get(graph);
  if (!searches) dependentPathSearches.set(graph, searches = new Map());
  let search = searches.get(start);
  if (!search) {
    if (searches.size >= MAX_KEPT_SEARCHES) searches.delete(searches.keys().next().value!);
    searches.set(start, search = new DependentPathSearch(graph, start));
  }
  return search;
}
function shortestDependentPathToTest(graph: DependencyGraph, changedFilePath: string, testPath: string): ImpactEvidencePath | undefined {
  const path = dependentPathSearch(graph, changedFilePath).pathTo(testPath);
  if (!path) return undefined;
  return { changedFile: changedFilePath, path, pathKind: "dependents" };
}
function collectScriptsAmong(candidates: Iterable<string>, isTestFile: IsTestFile, layout: RepositoryLayout): string[] { const result: string[] = []; for (const path of candidates) { if (isScriptFile(path, layout) && !isTestFile(path)) result.push(path); } return result.sort(); }
/** The repository's declaration that `path` affects no tests (diffci.json selectsNoTests), if it makes one. */
function declaredNoTests(path: string, profile: RepositoryProfile): { files: string[]; because: string } | undefined {
  return (profile.diffciConfig?.selectsNoTests ?? []).find((entry) => entry.files.some((glob) => matchesTestGlob(path, glob)));
}
function makeEvidence(reason: ImpactReason, changedFile: string, message: string, affectedFile?: string, path?: ImpactEvidencePath): ImpactEvidence { return { reason, source: impactReasonSource(reason), changedFile, affectedFile, message, path }; }

function classifyChangedFile(file: ChangedFile, isTestFile: IsTestFile, layout: RepositoryLayout, repositoryFiles?: ReadonlySet<string>, referenceResolved: ReadonlySet<string> = new Set(), pythonSources: ReadonlySet<string> = new Set()): ChangedImpact["category"] {
  const path = file.path;
  const oldPath = file.oldPath;
  // Only coding agents read these (file-references.ts, isAgentConfigurationPath).
  if (isAgentConfigurationPath(path) && (!oldPath || isAgentConfigurationPath(oldPath))) return "docs";
  // Content inspection in analyzeGitDelta showed these cannot change how tests run; who reads them is
  // resolved by reference (2026-10-21).
  if (referenceResolved.has(path)) return "unknown";
  if (isConfigFile(path) || (oldPath && isConfigFile(oldPath))) return "config";
  if (isInfrastructureFile(path) || (oldPath && isInfrastructureFile(oldPath))) return "infrastructure";
  if (infrastructureRole(path) === "data") return "unknown";
  if (isDatabaseFile(path) || (oldPath && isDatabaseFile(oldPath))) return "database";
  // A .py file is code only where the Python adapter modelled it (2026-11-06); elsewhere, such as a
  // script in a JavaScript repository, it stays an unknown file whose readers are resolved by reference.
  if (isSourceFilePath(path) || pythonSources.has(path)) {
    if (isTestFile(path)) return "test";
    if (isScriptFile(path, layout)) return "script";
    if (classifyNextEntryPoint(path, layout)) return "entry-point";
    return "source";
  }
  // Translation metadata is YAML, but only a known metadata tag beside an existing Markdown document
  // is documentation. Keep this ahead of generic asset classification now that YAML is an asset type.
  if (isTranslatedDocumentationCompanion(path, repositoryFiles)) return "docs";
  if (isAssetFilePath(path)) return "asset";
  if (isDocumentationFile(path, layout)) return "docs";
  // Recorded test inputs under <scope>/tests/<snapshots|fixtures>/ are owned by the tests beside them
  // (src/repo/test-fixture-ownership.ts). Only claimed when an owner can actually be resolved at HEAD.
  if (resolveTestFixtureOwners(path, isTestFile, repositoryFiles)) return "test-fixture";
  return "unknown";
}

/**
 * Executable directly-changed tests (2026-08-24): the set of added / modified / renamed-destination /
 * copied-destination test files in a delta that MUST be present in the final selected-test set. This is
 * the "changed-test self-selection" invariant's input. Deleted tests are excluded (their paths no longer
 * exist at HEAD and must never be executed; a deleted test is instead handled conservatively elsewhere).
 * Only `file.path` is considered here: for a rename/copy that is the destination (the source identity is
 * `file.oldPath` and is intentionally not a test to run).
 */
export function directlyChangedExecutableTests(delta: GitDelta, isTestFile: IsTestFile): string[] {
  const result = new Set<string>();
  for (const file of delta.files) {
    if (file.changeType === "deleted") continue;
    const path = file.path;
    if (isSourceFilePath(path) && isTestFile(path)) result.add(path);
  }
  return Array.from(result).sort();
}

/**
 * Translated-documentation companion records (2026-08-23, docs/research/2026-08-23-deepseek-harness-
 * benchmark.md): the deepseek-harness benchmark showed 26/28 fallbacks carried "Unknown changed file"
 * and 777 of those files were `<doc>.i18n.yaml` - per-document translation-pairing metadata (the git
 * blob hashes of `<doc>.md` / `<doc>.zh.md`) consumed only by a pre-push gate and a merge driver,
 * never by runtime code or tests. Classifying them as docs is a RELATIONSHIP rule, not a YAML rule:
 *   1. the file name is `<base>.<tag>.yaml|yml` where <tag> denotes translation METADATA
 *      (`i18n`, `l10n`, `translation`, `translations`) - NOT a locale code, because `<base>.en.yaml`
 *      is just as plausibly runtime i18n content loaded by a site generator;
 *   2. a Markdown document `<base>.md` / `<base>.mdx` exists beside it at HEAD - the companion must
 *      actually accompany a document; and
 *   3. the caller supplied the HEAD file list at all. Without it the relationship cannot be verified
 *      and the file stays "unknown" (full validation) - existing callers that pass nothing see
 *      byte-identical behavior.
 * Ordinary YAML (CI config, locale bundles under `locales/`, anything without the documented
 * companion) never reaches this check as docs. Config/infra/database classification runs first, so
 * e.g. `.github/README.i18n.yaml` still counts as config.
 */
const TRANSLATION_METADATA_TAGS = new Set(["i18n", "l10n", "translation", "translations"]);
export function isTranslatedDocumentationCompanion(filePath: string, repositoryFiles: ReadonlySet<string> | undefined): boolean {
  if (!repositoryFiles) return false;
  const base = posix.basename(filePath);
  const match = /^(.+)\.([A-Za-z0-9_-]+)\.(yaml|yml)$/.exec(base);
  if (!match) return false;
  const [, docStem, tag] = match;
  if (!docStem || !tag || !TRANSLATION_METADATA_TAGS.has(tag.toLowerCase())) return false;
  const dir = posix.dirname(filePath);
  const companionBase = dir === "." ? docStem : `${dir}/${docStem}`;
  return repositoryFiles.has(`${companionBase}.md`) || repositoryFiles.has(`${companionBase}.mdx`);
}

export interface ImpactAnalyzeOptions {
  /** Repo-relative paths of every file present at HEAD (e.g. `git ls-tree -r --name-only <head>`).
   * Enables relationship-based classification (see isTranslatedDocumentationCompanion). Optional -
   * omitting it disables those rules and keeps prior behavior exactly. */
  repositoryFiles?: ReadonlySet<string>;
  /** Reads a repo-relative file at HEAD (undefined when unreadable, binary or too large). Together with
   * `repositoryFiles` it enables resolving the readers of non-code files by reference
   * (src/repo/file-references.ts). Omitting it keeps such files unknown, exactly as before. */
  readRepositoryFile?: (path: string, maxBytes?: number) => string | undefined;
  /** Let a file the root test script runs directly be covered by running that phase
   * (ImpactResult.testPhases) instead of falling back. Only for callers that execute the phases. */
  selectTestPhases?: boolean;
}

function changedFileReasons(file: ChangedFile): ImpactReason[] {
  switch (file.changeType) {
    case "added": return ["DIRECT_CHANGE"];
    case "deleted": return ["DIRECT_CHANGE", "DELETED_FILE_LEGACY_DEPENDENTS"];
    case "renamed": return ["DIRECT_CHANGE", "RENAMED_FILE_LEGACY_IDENTITY"];
    default: return ["DIRECT_CHANGE"];
  }
}

export interface AlwaysRunCheck {
  name: string;
  reason: ImpactReason;
  /** Regular expressions, for checks constructed in code. */
  patterns: RegExp[];
  /** Globs, for checks a repository declares about itself (src/repo/repo-config.ts). */
  globs?: string[];
}

/**
 * No always-run policy by default (Phase 01 follow-up, 2026-08-26).
 *
 * This was a list of three checks matching `test-security.js`, `test-api-guardrails`, `verify-*.test.`
 * and `scripts/*.test.mjs` - DiffCI's and DentalPresence's own file names, compiled into the engine and
 * applied to every repository analysed. On any other repository they matched nothing, so the policy was
 * a repo-specific default that was also dead weight everywhere else.
 *
 * The policy is worth having; the list belongs to the repository. A repository declares its own via
 * `diffci.alwaysRunTests` in package.json or a `diffci.json` (src/repo/repo-config.ts), and this
 * repository declares its three there. Absent configuration means no always-run policy rather than a
 * guessed one.
 */
export const DEFAULT_ALWAYS_RUN_CHECKS: AlwaysRunCheck[] = [];

/** Turns the repository's declared always-run globs into a check, so the policy is applied by exactly
 * the same code path as an explicitly-constructed one. */
function alwaysRunChecksFromProfile(profile: RepositoryProfile): AlwaysRunCheck[] {
  const globs = profile.diffciConfig?.alwaysRunTests ?? [];
  if (globs.length === 0) return [];
  return [
    {
      name: "repository-declared",
      reason: "ALWAYS_RUN_POLICY",
      patterns: [],
      globs: [...globs],
    },
  ];
}

/** The project file standing for an Android resource, asset or manifest, present or deleted (#586). */
function androidResourceOwner(path: string, profile: RepositoryProfile): string | undefined {
  const roots = profile.androidResourceRoots ?? {};
  const root = Object.keys(roots).find((root) => root.endsWith("/") ? path.startsWith(root) : path === root);
  return root === undefined ? undefined : roots[root];
}

/** For a removed source or resource of a Gradle or Maven build, a file of the project that held it, or "" when the
 * project is unknown or has no file left. Code in the same package uses a class without importing it. */
function removedJvmOwner(path: string, graph: DependencyGraph, profile: RepositoryProfile, repositoryFiles: ReadonlySet<string> | undefined): string | undefined {
  const projects = profile.jvmProjects;
  if (!projects || !repositoryFiles || repositoryFiles.has(path) || hasNode(graph, path)) return undefined;
  if (!/\.(?:java|kt|groovy|scala)$/.test(path) && !/(?:^|\/)src\/[^/]+\/resources\//.test(path)) return undefined;
  // A changed Groovy or Scala file requires full validation, so a removed one does too.
  if (/\.(?:groovy|scala)$/.test(path)) return "";
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    const key = dir === "." ? "" : dir;
    if (Object.hasOwn(projects, key)) return projects[key]!;
    if (key === "") return "";
  }
}

/** A file Gradle or Maven reads itself. Scripts that name it say nothing about what it does to the build. */
function isJvmBuildInput(path: string, profile: RepositoryProfile): boolean {
  return profile.jvmProjects !== undefined && !/(?:^|\/)src\/[^/]+\/resources\//.test(path)
    && /(?:^|\/)(?:[^/]+\.gradle(?:\.kts)?|gradle\.(?:properties|lockfile)|[^/]+\.versions\.toml|verification-metadata\.xml|(?:gradle|maven)-wrapper\.(?:properties|jar)|pom\.xml|\.mvn\/[^/]+)$/.test(path);
}

export class ImpactAnalyzer {
  private alwaysRunChecks: AlwaysRunCheck[];
  private isTestFile: IsTestFile = DEFAULT_TEST_FILE_MATCHER;
  private layout: RepositoryLayout = UNKNOWN_REPOSITORY_LAYOUT;
  private repositoryFiles: ReadonlySet<string> | undefined;
  private contentCleared: ReadonlySet<string> = new Set();
  private selectionNeutral: ReadonlySet<string> = new Set();
  private dependencyLockfile: string | undefined;
  private packageJsonSpecifiersOnly = false;
  private specifiersOnlyManifests: ReadonlySet<string> = new Set();
  private metadataOnlyManifests: ReadonlySet<string> = new Set();
  private denoVersionOnlyConfigs: ReadonlySet<string> = new Set();
  private nestedNpmPackages: NonNullable<GitDelta["analysis"]["nestedNpmPackages"]> = {};
  /** Packages no importer requests any more that had no executable (GitDeltaAnalysis.pnpmDroppedWithoutBin, #504). */
  private droppedWithoutBin: ReadonlySet<string> = new Set();
  private exportsRemaps: ReadonlyMap<string, { targets: readonly string[]; dataChanged: boolean }> = new Map();
  private readRepositoryFile: ((path: string) => string | undefined) | undefined;
  private readLargeFile: ((path: string) => string | undefined) | undefined;
  private goListsRepository: boolean | undefined;
  private sortedRepositoryFiles: string[] = [];
  /** Read only when a workflow step runs a script outside the root package. */
  private packageScripts: () => readonly PackageScripts[] = () => [];
  private compiledProjectCache: CompiledProject[] | undefined;
  private goEmbedPaths = new Set<string>();
  private pythonAssets = new Set<string>();
  /** Cargo-only repositories (#463): changed files outside every Cargo package that no Rust source
   * names. Cargo never compiles or runs them, so they select no Rust tests. */
  private rustUnnamedFiles = new Set<string>();
  /** Those files, the ones Rust sources name (assets) and documentation there: Cargo runs none of the
   * scripts beside them, so none reaches its folder's script blockers. */
  private rustOutsideFiles = new Set<string>();
  /** #445: the manifests of the workspace members a modelled root Cargo.lock change reaches, and the root
   * files (Cargo.lock, and Cargo.toml for a pins-only edit) it stands for. Undefined: not modelled. */
  private cargoLock: { manifests: string[]; paths: Set<string> } | undefined;
  private goModules: { anchors: string[]; paths: Set<string> } | undefined;
  private selectTestPhases = false;
  private testPhases = new Set<string>();
  private workersOutsideSuite: boolean | undefined;
  private runtimeTestSelection = false;
  /** Platform files of this repository (platform-suffixes.ts), for removed files. */
  private platformFile: RegExp | undefined;
  /** Astro content reads, and the fallback reason of the unread components that use each reader (#593). */
  private contentLoads: { reader: string; directory: string; matcher: RegExp; componentReason?: string }[] = [];
  private typeTestGlobs: readonly string[] = [];
  /** A file a type-test runner checks: its outcome depends on types, which runtime and export-level selection ignore. */
  private isTypeTest(path: string): boolean {
    return TYPE_TEST_FILE.test(path) || TYPE_CHECK_TEST_FILE.test(path) || this.typeTestGlobs.some((glob) => matchesTestGlob(path, glob));
  }
  /** Export-level bindings (export-reach.ts) and each test's reach under them, per analysis. */
  private bindings: DependencyGraphResult["bindings"];
  private runtimeForward = new Map<string, string[]>();
  private runtimeImporters: Map<string, string[]> | undefined;
  private edgeKindsByPair: Map<string, Set<string>> | undefined;
  private externalImports: Set<string> | undefined;
  private exportReach = new Map<string, Set<string>>();
  /** Declared dispatch registries (dispatch-registry.ts), read once per analysis, and the walks they need. */
  private dispatchRegistries: DispatchRegistry[] | undefined;
  private allForward: Map<string, string[]> | undefined;
  private outsideRegistryClosures = new Map<string, { files: Set<string>; touches: boolean }>();
  private unresolved: readonly UnresolvedDependency[] = [];
  /** Why each changed file the reference resolver could not narrow is unresolvable, for fallbackDetails. */
  private referenceBlockers = new Map<string, string[]>();
  /** This analysis's fallback reasons so far. They are only ever added to, so once there is one the plan
   * runs the full suite whatever else is found, and resolveByReference stops searching (2026-11-15). */
  private fallbackSoFar: readonly string[] = [];
  /** Changed files whose readers were not searched because the full suite was already required. */
  private readersNotSearched = new Set<string>();
  private walkerTests: string[] | undefined;
  private textReaderTests: string[] | undefined;
  /** Tests that list every repository file, and whether they read them (file-references.ts, repositoryListing). */
  private repositoryListers: Array<{ test: string; listing: "contents" | "names" }> | undefined;
  private knownTests: string[] | undefined;
  private declaredCovered = new Set<string>();
  private setupScopedPaths = new Set<string>();
  /** Go test files grouped by their package's directory value (`profile.goTestPackages` keys are test
   * files; go test files always end `_test.go`). Built once per analysis. */
  private goPackageTestFilesByOwner = new Map<string, string[]>();
  /** Each go-reported package's full file list keyed like `testPackages` (owner itself included). Profiles
   * from the current adapter put a package's test files into `sourcePaths` too, so when this map is
   * populated a package's members are exactly its sourcePaths; legacy cached profiles leave it empty. */
  private goSourceFilesByOwner = new Map<string, string[]>();
  /** Every go-reported package's testdata-reading candidates keyed by its directory: with source
   * metadata the package's members (ordinary sources and test files, a package without tests of its
   * own included — helpers there read other packages' testdata for their callers' tests); legacy
   * cached profiles only ever knew the listed tests. The cross-package scan checks every package's
   * entry except the owner (2026-11-09, review of #85). */
  private goReadersByPackage = new Map<string, string[]>();
  /** Repository files that no go-reported package reported — code outside package discovery whose
   * references to a package's testdata disqualify the selective route like a cross-package one:
   * tests in nested modules or other languages, ordinary `.go` files excluded from package
   * discovery, and non-test source modules in a mixed repository. Their readers run with a
   * different working directory, so the package-owned convention cannot hold for them. */
  private goOutsideReaders = new Set<string>();
  /** A changed `testdata/` path selects its owning package's tests when the parent directory is a Go
   * package with tests and no other package's test file names it by reference; every other
   * discovery-excluded path keeps full validation. */
  private goPackageTestDataOwner = new Map<string, string>();
  /** Directory-level verdicts keyed by testdata directory, scoped to one analysis run. Every
   * changed file under the same tree asks the same question of the same readers; the file-specific
   * token check stays per file (review of #90). */
  private goTestDataDirDisqualified = new Map<string, boolean>();

  /** Test files known to the graph: nodes matching the profile's test globs or the test-file matcher. */
  private knownTestPaths(profile: RepositoryProfile, graph: DependencyGraph): string[] {
    if (this.knownTests) return this.knownTests;
    const known = new Set<string>();
    // Adapter repositories (pytest, Maven) declare no JavaScript test locations, so the matcher must not
    // depend on profile.tests being non-empty.
    for (const node of graph.nodes) {
      if (this.isTestFile(node.path) || profile.tests.some((testLocation) => matchesTestGlob(node.path, testLocation.glob))) known.add(node.path);
    }
    this.knownTests = [...known].sort();
    return this.knownTests;
  }

  /**
   * The tests the repository's declared inputs (src/repo/repo-config.ts, `inputs`) select for a changed
   * path, or undefined when no declaration names the path (2026-11-05). An empty array means a declaration
   * names it but its `tests` globs match nothing: a stale declaration, which must not stand in for evidence.
   */
  private declaredTests(path: string, profile: RepositoryProfile, graph: DependencyGraph): string[] | undefined {
    const inputs = (profile.diffciConfig?.inputs ?? []).filter((input) => input.files.some((glob) => matchesTestGlob(path, glob)));
    if (inputs.length === 0) return undefined;
    const globs = inputs.flatMap((input) => input.tests);
    // Go profiles declare no test locations (`profile.tests` is a JS-runner notion), so the go
    // adapter's package-reported `_test.go` files join the candidates; without them a declaration
    // naming any Go path is always stale and files the very fallback the declaration was meant to
    // override. They are additional candidates behind globs the repository names - nothing is
    // selected that the declaration did not ask for (2026-11-09, issue #83).
    const goTestCandidates = profile.adapters?.some(adapter => adapter.id === "go")
      ? Object.keys(profile.goTestPackages ?? {}).filter(test => test.endsWith("_test.go"))
      : [];
    return [...this.knownTestPaths(profile, graph), ...goTestCandidates].filter((test) => globs.some((glob) => matchesTestGlob(test, glob)));
  }

  /**
   * Whether an `exclusive` declaration (repo-config.ts) names `path` and its tests exist, so the declared
   * tests, already selected, stand in for reader resolution (2026-12-11). Records why in the plan.
   */
  /** A test that is in this directory or depends on code in it. Tests that name the directory to run
   * something there are found by reference. */
  private testReachedFrom(dir: string, graph: DependencyGraph): string | undefined {
    return this.sortedRepositoryFiles.find((path) => path.startsWith(`${dir}/`)
      && (this.isTestFile(path) || (hasNode(graph, path) && graph.transitiveDependentsOf(path).some((dependent) => this.isTestFile(dependent)))));
  }

  /** Files that can load what a dependency change moved. A nested npm package installs into its own
   * node_modules, which Node finds only from files of that directory; one elsewhere needs its path. */
  private filesLoadingChange(): readonly string[] {
    const dirs = Object.keys(this.nestedNpmPackages);
    if (dirs.length === 0) return this.sortedRepositoryFiles;
    return this.sortedRepositoryFiles.filter((path) => dirs.some((dir) => path.startsWith(`${dir}/`))
      || ((isSourceFilePath(path) || isImplicitlyLoadedFile(path) || /\.(?:sh|bash|zsh|ps1|cmd|bat)$/i.test(path)) && dirs.some((dir) => (this.readRepositoryFile?.(path) ?? "").includes(dir))));
  }

  private exclusivelyDeclared(path: string, profile: RepositoryProfile, graph: DependencyGraph, evidence?: ImpactEvidence[]): boolean {
    const entries = (profile.diffciConfig?.inputs ?? []).filter((input) => input.exclusive && input.files.some((glob) => matchesTestGlob(path, glob)));
    if (entries.length === 0) return false;
    const known = this.knownTestPaths(profile, graph);
    // Every exclusive entry naming the path must still match a test: a stale one is not evidence.
    if (!entries.every((input) => known.some((test) => input.tests.some((glob) => matchesTestGlob(test, glob))))) return false;
    for (const input of entries) {
      evidence?.push(makeEvidence("DECLARED_INPUT", path, `${path} is read only by its declared tests: ${input.because} (diffci.json inputs, exclusive)`));
    }
    return true;
  }

  /**
   * Groups the Go adapter's test files by their package's directory and maps each changed
   * `testdata/` path to its owning package (`testdata` is excluded from package discovery, so go
   * list cannot report this ownership itself; the go tool runs a package's tests with its
   * directory as the working directory, which is the convention the path follows). Paths that
   * qualify select that package's tests for the changed path instead of full validation; a legacy
   * cached profile without test-package evidence, repository contents being unavailable, a parent
   * directory that is no Go package with tests, `_`-prefixed or `.`-prefixed directories, or
   * another package naming the path or its `testdata` directory by literal reference (its test
   * files or ordinary sources, a helper package with no tests of its own included, or a source
   * module outside the go-reported packages; also, a `_`/`.`-prefixed directory inside the
   * testdata tree) leave the fallback as before.
   */
  private mapGoPackageTestData(delta: GitDelta, profile: RepositoryProfile): Map<string, string> {
    this.goPackageTestDataOwner = new Map();
    this.goTestDataDirDisqualified = new Map();
    const byOwner = new Map<string, string[]>();
    for (const [test, owner] of Object.entries(profile.goTestPackages ?? {})) {
      if (!test.endsWith("_test.go")) continue;
      const tests = byOwner.get(owner);
      if (tests) tests.push(test);
      else byOwner.set(owner, [test]);
    }
    this.goPackageTestFilesByOwner = byOwner;
    // The current go adapter puts each package's test files into `sourcePaths`, so with source
    // metadata a package's members are exactly its sourcePaths and the test-file grouping only
    // stands in for it.
    this.goSourceFilesByOwner = new Map<string, string[]>();
    const knownSources = new Set<string>();
    for (const source of profile.goDependencyPaths?.sources ?? []) {
      knownSources.add(source);
      const dir = source.slice(0, source.lastIndexOf("/"));
      const pkg = dir ? `./${dir}` : ".";
      const members = this.goSourceFilesByOwner.get(pkg);
      if (members) members.push(source);
      else this.goSourceFilesByOwner.set(pkg, [source]);
    }
    // The cross-package scan checks every go-reported package's readers, not only packages with
    // tests: a helper in an ordinary `.go` file of a package with no tests of its own (the
    // `testutil/golden.go` pattern) can read a package's testdata on behalf of its callers' tests,
    // and such a package never enters the test-file grouping (2026-11-09, review of #85). With
    // source metadata a package's readers are its sourcePaths (which include its test files);
    // legacy cached profiles only ever knew the listed tests, so their entries keep just those.
    this.goReadersByPackage = new Map();
    for (const pkg of new Set([...this.goSourceFilesByOwner.keys(), ...byOwner.keys()])) {
      const sourceFiles = this.goSourceFilesByOwner.get(pkg);
      const testFiles = byOwner.get(pkg);
      if (sourceFiles?.length) {
        this.goReadersByPackage.set(pkg, testFiles?.length ? [...new Set([...sourceFiles, ...testFiles])] : sourceFiles);
      } else {
        this.goReadersByPackage.set(pkg, testFiles ?? []);
      }
    }
    // And readers outside every go-reported package (tests in nested modules or other languages,
    // ordinary `.go` files excluded from package discovery, and non-test source modules in a mixed
    // repository) can name a package's testdata directly; they run with a different working
    // directory, so the package-owned convention cannot hold and such a reference disqualifies
    // the selective route (2026-11-09, review of #85).
    const reportedGoTests = new Set(Object.keys(profile.goTestPackages ?? {}));
    const pythonSources = new Set(profile.pythonSources ?? []);
    this.goOutsideReaders = new Set((this.sortedRepositoryFiles ?? []).filter(file =>
      !knownSources.has(file) && !reportedGoTests.has(file)
      && (isSourceFilePath(file) || pythonSources.has(file) || this.isTestFile(file))));
    if (!profile.goTestPackages || !this.readRepositoryFile) return this.goPackageTestDataOwner;
    const readRepositoryFile = this.readRepositoryFile;
    for (const path of new Set(delta.files.flatMap(allChangePaths))) {
      const owner = this.goPackageTestDataOwnerFor(path, byOwner, readRepositoryFile);
      if (owner !== undefined) this.goPackageTestDataOwner.set(path, owner);
    }
    return this.goPackageTestDataOwner;
  }

  private goPackageTestDataOwnerFor(
    path: string,
    byOwner: ReadonlyMap<string, string[]>,
    readRepositoryFile: (path: string) => string | undefined,
  ): string | undefined {
    const segments = path.split("/");
    const at = segments.indexOf("testdata");
    if (at === -1) return undefined;
    // An embedded testdata file is a production runtime input, not only test input: it keeps the
    // embed fallback, and never takes the package-owned test data route.
    if (this.goEmbedPaths.has(path)) return undefined;
    // Only `testdata` gets the package convention: discovery-excluded directory names around it
    // (both on the way to the package and inside the testdata tree) keep the fallback.
    const ignored = (segment: string) => segment === "" || segment.startsWith("_") || segment.startsWith(".");
    if (segments.slice(0, at).some(ignored) || segments.slice(at + 1).some(ignored)) return undefined;
    const owner = segments.slice(0, at).length === 0 ? "." : `./${segments.slice(0, at).join("/")}`;
    const tests = byOwner.get(owner);
    if (!tests?.length) return undefined;
    const dataDir = [...segments.slice(0, at), "testdata"].join("/");
    const bareTestdata = (token: { value: string; bare: boolean }) => !(token.bare && token.value === "testdata");
    const fileTokens = referenceTokens(path);
    const dirTokens = referenceTokens(dataDir);
    // A go-reported package's readers run with that package as their working directory, so a bare
    // `testdata` there names their own tree, not this one. Drop that token for them (but keep the
    // slash-bearing path and the bare ancestor package name, so `filepath.Join("..", "p",
    // "testdata")` is still caught). Readers outside package discovery have an unknown working
    // directory and keep the conservative, unfiltered pattern (review of #90).
    const filePattern = referencePattern(fileTokens.filter(bareTestdata));
    const dirPattern = referencePattern(dirTokens.filter(bareTestdata));
    const outsideFilePattern = referencePattern(fileTokens);
    const outsideDirPattern = referencePattern(dirTokens);
    // A package below the owner also runs with its own directory as the working
    // directory, so a bare `testdata` there can reach the owner's tree via `..`
    // (for p/sub reading p/testdata, `../testdata`). Those readers need the
    // unfiltered patterns too, or the prefilter never reaches the path resolver.
    const below = (pkg: string) => owner === "." || pkg.startsWith(`${owner}/`);
    const patternsFor = (pkg: string) => below(pkg)
      ? { file: outsideFilePattern, dir: outsideDirPattern }
      : { file: filePattern, dir: dirPattern };
    const referencesOf = (reader: string, content: string) => isGoReaderFile(reader) ? goReaderReferences(content) : content;

    // Directory-level verdict: same readers and same directory tokens for every changed file under
    // this tree. Cache it for the rest of the analysis run and short-circuit the whole tree when a
    // reader names it (review of #90). One read per reader even across both checks below.
    const contents = new Map<string, string | undefined>();
    const read = (reader: string) => {
      if (!contents.has(reader)) contents.set(reader, readRepositoryFile(reader));
      return contents.get(reader);
    };
    let dirDisqualified = this.goTestDataDirDisqualified.get(dataDir);
    if (dirDisqualified === undefined) {
      dirDisqualified = false;
      for (const [pkg, readers] of this.goReadersByPackage) {
        if (pkg === owner) continue;
        const { dir } = patternsFor(pkg);
        for (const reader of readers) {
          const content = read(reader);
          // An unreadable reader could still name the testdata, so answer conservatively.
          if (content === undefined || contentNamesPath(referencesOf(reader, content), reader, dataDir, dir, true)) {
            dirDisqualified = true;
            break;
          }
        }
        if (dirDisqualified) break;
      }
      // Readers outside the go-reported packages (tests of nested modules or other languages,
      // ordinary `.go` files outside package discovery, non-test source modules in a mixed
      // repository) never take the package-owned convention: their tests run with a different
      // working directory, so a reference there disqualifies like a cross-package one (review #85).
      if (!dirDisqualified) {
        for (const reader of this.goOutsideReaders) {
          const content = read(reader);
          if (content === undefined || contentNamesPath(referencesOf(reader, content), reader, dataDir, outsideDirPattern, true)) {
            dirDisqualified = true;
            break;
          }
        }
      }
      this.goTestDataDirDisqualified.set(dataDir, dirDisqualified);
    }
    if (dirDisqualified) return undefined;

    // File-specific tokens (basename and full path) still need checking per changed file.
    for (const [pkg, readers] of this.goReadersByPackage) {
      if (pkg === owner) continue;
      const { file } = patternsFor(pkg);
      for (const reader of readers) {
        const content = read(reader);
        if (content === undefined) return undefined;
        if (contentNamesPath(referencesOf(reader, content), reader, path, file, true)) return undefined;
      }
    }
    for (const reader of this.goOutsideReaders) {
      const content = read(reader);
      if (content === undefined) return undefined;
      if (contentNamesPath(referencesOf(reader, content), reader, path, outsideFilePattern, true)) return undefined;
    }
    return owner;
  }

  /** Dependents whose tests a change to `path` can affect. When the graph allows runtime selection
   * (DependencyGraphResult.runtimeTestSelection) an `import type` edge selects only type tests. */
  private testDependents(graph: DependencyGraph, path: string, dependents: readonly string[], options?: DependentsOptions): ReadonlySet<string> {
    if (!this.runtimeTestSelection || !graph.transitiveRuntimeDependentsOf) return new Set(dependents);
    const selected = new Set(graph.transitiveRuntimeDependentsOf(path, options));
    for (const dependent of dependents) if (this.isTypeTest(dependent)) selected.add(dependent);
    return selected;
  }

  /** Tests among `loaders` whose code reaches `importer` by name and can call the functions holding its computed
   * loads, or all of them when neither walk applies. */
  private computedLoadRunners(importer: string, loaders: string[], refs: readonly UnresolvedDependency[], graphResult: DependencyGraphResult): string[] {
    const { graph } = graphResult;
    const bindings = this.bindings;
    if (!bindings || bindings[importer]?.computedAtLoad || !bindings[importer]) return loaders;
    const certain = wholeModuleReachers(importer, bindings, this.runtimeReverse(), !this.runtimeTestSelection);
    // A specifier only known at run time has type `any`, so type-checking a test (Jest may, in a package that
    // uses it) says nothing about what is loaded: such a test counts only when it can run the load, as any other.
    const typed = refs.some((ref) => ref.generated || ref.reason !== COMPUTED_SPECIFIER_REASON);
    const reaching = loaders.filter((test) => test === importer || (typed && this.isTypeTest(test)) || certain.has(test) || this.reachOf(test, bindings).has(importer));
    const read = this.readRepositoryFile;
    if (!read || !reaching.length || typed) return reaching;
    const running = callReach(importer, refs.map((ref) => ref.specifier), {
      bindings, read,
      importersOf: (path) => this.runtimeReverse().get(path) ?? [],
      importsOf: (path) => this.runtimeForward.get(path) ?? [],
      isExternal: (from, specifier) => this.externalSpecifiers(graphResult).has(`${from}\0${specifier}`),
      edgeKinds: (from, to) => this.runtimeEdgeKinds(graph).get(`${from}\0${to}`) ?? new Set(),
      isTest: (path) => this.isTestFile(path),
    });
    if (!running) return reaching;
    const called = new Set<string>([importer, ...running]);
    for (const path of running) for (const test of this.testDependents(graph, path, graph.transitiveDependentsOf(path))) called.add(test);
    return reaching.filter((test) => called.has(test));
  }

  /** `importer\0specifier` pairs that only ever resolve to a package from outside the repository or a Node module. */
  private externalSpecifiers(graphResult: DependencyGraphResult): ReadonlySet<string> {
    if (!this.externalImports) {
      this.externalImports = new Set();
      const inside = new Set<string>();
      for (const { importer, specifier, resolution } of graphResult.references) {
        (resolution === "external-package" || resolution === "platform-builtin" ? this.externalImports : inside).add(`${importer}\0${specifier}`);
      }
      for (const pair of inside) this.externalImports.delete(pair);
    }
    return this.externalImports;
  }

  /** The kinds of edge between two files, for the whole graph. */
  private runtimeEdgeKinds(graph: DependencyGraph): ReadonlyMap<string, ReadonlySet<string>> {
    if (!this.edgeKindsByPair) {
      this.edgeKindsByPair = new Map();
      for (const { from, to, kind } of graph.edges) {
        const key = `${from}\0${to}`;
        const kinds = this.edgeKindsByPair.get(key);
        if (kinds) kinds.add(kind); else this.edgeKindsByPair.set(key, new Set([kind]));
      }
    }
    return this.edgeKindsByPair;
  }

  private runtimeReverse(): ReadonlyMap<string, readonly string[]> {
    if (!this.runtimeImporters) {
      this.runtimeImporters = new Map();
      for (const [from, targets] of this.runtimeForward) for (const to of targets) {
        const importers = this.runtimeImporters.get(to);
        if (importers) importers.push(from); else this.runtimeImporters.set(to, [from]);
      }
    }
    return this.runtimeImporters;
  }

  private reachOf(test: string, bindings: NonNullable<DependencyGraphResult["bindings"]>): Set<string> {
    let reach = this.exportReach.get(test);
    if (!reach) {
      reach = exportLevelReach(test, bindings, (file) => this.runtimeForward.get(file) ?? [], !this.runtimeTestSelection);
      this.exportReach.set(test, reach);
    }
    return reach;
  }

  /** Drops tests whose imports never reach `path` by name (export-reach.ts). Without bindings (older
   * caches) the file-level set stands. */
  private exportLevelTests(path: string, tests: ReadonlySet<string>, evidence: ImpactEvidence[]): ReadonlySet<string> {
    // Type tests (`*.test-d.ts`, tstyche's `*.tst.ts`) check types, which the walk does not narrow.
    const bindings = this.bindings;
    if (!bindings) return tests;
    const kept = new Set<string>();
    const droppedTests: string[] = [];
    let reaching = 0;
    const certain = wholeModuleReachers(path, bindings, this.runtimeReverse(), !this.runtimeTestSelection);
    for (const test of tests) {
      if (!this.isTestFile(test) || this.isTypeTest(test)) { kept.add(test); continue; }
      if (certain.has(test) || this.reachOf(test, bindings).has(path)) { kept.add(test); reaching++; } else droppedTests.push(test);
    }
    if (!droppedTests.length) return kept;
    // A barrel still loads every module it re-exports, so an error thrown while `path` loads fails every
    // importer, used names or not. Any test that reaches `path` by name shows such an error; when none does,
    // keep one dropped test to load it.
    if (reaching === 0) kept.add(droppedTests.sort()[0]!);
    const skipped = droppedTests.length - (reaching === 0 ? 1 : 0);
    if (skipped) evidence.push(makeEvidence("DEPENDENCY", path, `${skipped} test(s) import ${path} only through re-exports of names they do not use, in side-effect-free packages (export-level selection)${reaching === 0 ? `; ${droppedTests[0]} is kept to load it` : ""}`));
    return kept;
  }

  /** Runtime edges of the whole graph: every kind but assets, and type imports only where tests may be type-checked. */
  private forwardEdges(graph: DependencyGraph): Map<string, string[]> {
    if (!this.allForward) {
      const forward = new Map<string, string[]>();
      for (const edge of graph.edges) {
        if (edge.kind === "asset" || (edge.kind === "type-import" && this.runtimeTestSelection)) continue;
        const targets = forward.get(edge.from);
        if (targets) { if (!targets.includes(edge.to)) targets.push(edge.to); } else forward.set(edge.from, [edge.to]);
      }
      this.allForward = forward;
    }
    return this.allForward;
  }

  /** Files `start` loads without going through `registry`, and whether it loads `registry` at all. */
  private closureOutside(graph: DependencyGraph, start: string, registry: string): { files: Set<string>; touches: boolean } {
    const key = `${registry}\0${start}`;
    let closure = this.outsideRegistryClosures.get(key);
    if (!closure) {
      const forward = this.forwardEdges(graph);
      const files = new Set<string>();
      let touches = false;
      const stack = [start];
      while (stack.length) {
        const file = stack.pop()!;
        if (file === registry) { touches = true; continue; }
        if (files.has(file)) continue;
        files.add(file);
        for (const target of forward.get(file) ?? []) stack.push(target);
      }
      closure = { files, touches };
      this.outsideRegistryClosures.set(key, closure);
    }
    return closure;
  }

  private declaredRegistries(graph: DependencyGraph, profile: RepositoryProfile): DispatchRegistry[] {
    if (!this.dispatchRegistries) {
      const declared = profile.diffciConfig?.dispatchRegistries ?? [];
      const read = this.readRepositoryFile;
      const forward = this.forwardEdges(graph);
      this.dispatchRegistries = declared.map(({ module, export: exportName }) => {
        if (!read) return { module, exportName, error: "repository contents are unavailable" };
        return readDispatchRegistry(module, exportName, read, (from, specifier) => {
          const targets = new Set(forward.get(from) ?? []);
          return specifierCandidates(from, specifier).find((candidate) => targets.has(candidate));
        });
      });
    }
    return this.dispatchRegistries;
  }

  /**
   * Drops tests that reach a changed handler only through a declared dispatch registry and never name one
   * of its operations (dispatch-registry.ts, 2026-11-29).
   *
   * A test stays selected when it reaches `path` without passing through the registry, when its own code
   * (everything it loads outside the registry) names one of the changed entry's operations as a string,
   * or when that code enumerates, spreads, iterates or computes an index into the registry. Nothing is
   * narrowed when the registry itself changed, when its shape or the entry's names cannot be read, or when
   * the registry reaches `path` through a module it does not spread. As in exportLevelTests, one dropped
   * test is kept when none remains, so an error thrown while `path` loads still fails a selected test.
   */
  private registryLevelTests(path: string, tests: ReadonlySet<string>, graph: DependencyGraph, profile: RepositoryProfile, evidence: ImpactEvidence[]): ReadonlySet<string> {
    const read = this.readRepositoryFile;
    if (!read || !profile.diffciConfig?.dispatchRegistries?.length) return tests;
    let current = tests;
    for (const registry of this.declaredRegistries(graph, profile)) {
      if (path === registry.module) continue;
      if (!registry.entries) {
        // Evidence, not a fallback: the declaration only narrows, so without it the import-level selection stands.
        const note = `Dispatch registry ${registry.module} was not narrowed: ${registry.error ?? "its shape is not understood"}`;
        if (!evidence.some((item) => item.message === note)) evidence.push(makeEvidence("DEPENDENCY", registry.module, note));
        continue;
      }
      const owning = registry.entries.filter((entry) => this.closureOutside(graph, entry.module, registry.module).files.has(path));
      if (!owning.length) continue;
      const unread = owning.find((entry) => entry.keys === undefined);
      if (unread) {
        evidence.push(makeEvidence("DEPENDENCY", path, `${path} is in ${unread.module}, whose operation names in ${registry.module} could not be read statically; every test that loads the registry stays selected`));
        continue;
      }
      const entryModules = new Set(registry.entries.map((entry) => entry.module));
      const viaOther = (this.forwardEdges(graph).get(registry.module) ?? []).some((target) => !entryModules.has(target)
        && this.closureOutside(graph, target, registry.module).files.has(path));
      if (viaOther) continue;
      const keys = [...new Set(owning.flatMap((entry) => entry.keys ?? []))];
      if (!keys.length) continue;
      const kept = new Set<string>();
      const dropped: string[] = [];
      // Tests share most of their code, so each file is searched once per changed path.
      const usesFile = new Map<string, boolean>();
      const fileUses = (file: string): boolean => {
        let uses = usesFile.get(file);
        if (uses === undefined) {
          const content = read(file);
          // Unreadable code could name anything.
          uses = content === undefined || namesAnyKey(content, keys)
            || ((this.forwardEdges(graph).get(file) ?? []).includes(registry.module) && usesWholeRegistry(content, registry.exportName));
          usesFile.set(file, uses);
        }
        return uses;
      };
      for (const test of current) {
        if (!this.isTestFile(test) || this.isTypeTest(test)) { kept.add(test); continue; }
        const closure = this.closureOutside(graph, test, registry.module);
        if (!closure.touches || closure.files.has(path)) { kept.add(test); continue; }
        let uses = false;
        for (const file of closure.files) if (fileUses(file)) { uses = true; break; }
        if (uses) kept.add(test); else dropped.push(test);
      }
      if (!dropped.length) continue;
      const reaching = [...kept].some((test) => this.isTestFile(test) && !this.isTypeTest(test));
      if (!reaching) kept.add(dropped.sort()[0]!);
      const skipped = dropped.length - (reaching ? 0 : 1);
      if (skipped) evidence.push(makeEvidence("DEPENDENCY", path, `${skipped} test(s) load ${path} only through the dispatch registry ${registry.module} and never name its operations (${keys.slice(0, 3).join(", ")}${keys.length > 3 ? ", ..." : ""}; diffci.json dispatchRegistries)${reaching ? "" : `; ${dropped[0]} is kept to load it`}`));
      current = kept;
    }
    return current;
  }

  /** True when nothing in the repository runs a Worker (file-references.ts, suiteMayRunWorkers); false,
   * which keeps wrangler configs global, whenever repository contents are unavailable. */
  private workerConfigsOutsideSuite(): boolean {
    if (this.workersOutsideSuite === undefined) {
      this.workersOutsideSuite = Boolean(this.repositoryFiles && this.readRepositoryFile)
        && !suiteMayRunWorkers(this.sortedRepositoryFiles, this.readRepositoryFile!, isSourceFilePath);
    }
    return this.workersOutsideSuite;
  }
  constructor(alwaysRunChecks: AlwaysRunCheck[] = DEFAULT_ALWAYS_RUN_CHECKS) { this.alwaysRunChecks = alwaysRunChecks; }

  analyze(delta: GitDelta, graphResult: DependencyGraphResult, profile: RepositoryProfile, options: ImpactAnalyzeOptions = {}): ImpactResult {
    const start = process.hrtime.bigint();
    const { graph } = graphResult;
    this.isTestFile = testFileMatcherForProfile(profile);
    this.layout = repositoryLayout(profile);
    this.repositoryFiles = options.repositoryFiles;
    this.selectTestPhases = options.selectTestPhases === true;
    this.testPhases = new Set();
    this.workersOutsideSuite = undefined;
    this.platformFile = undefined;
    this.walkerTests = undefined;
    this.textReaderTests = undefined;
    this.repositoryListers = undefined;
    this.knownTests = undefined;
    this.declaredCovered = new Set();
    this.setupScopedPaths = new Set();
    this.runtimeTestSelection = graphResult.runtimeTestSelection === true;
    this.contentLoads = (graphResult.contentLoads ?? []).map(({ reader, directory, regex }) => ({
      reader, directory, matcher: new RegExp(`^${regex}$`),
      componentReason: graphResult.scopedAdapterBlockers?.find((blocker) => blocker.dependencies?.some((path) => path === reader || path.startsWith(directory)))?.reason,
    }));
    this.typeTestGlobs = graphResult.typeTestGlobs ?? [];
    this.bindings = graphResult.bindings;
    this.exportReach = new Map();
    this.dispatchRegistries = undefined;
    this.allForward = undefined;
    this.outsideRegistryClosures = new Map();
    this.runtimeForward = new Map();
    this.runtimeImporters = undefined;
    this.edgeKindsByPair = undefined;
    this.externalImports = undefined;
    // Where tests may be type-checked as they run (no runtime test selection: Jest, ts-jest, tstyche, tsd,
    // --typecheck), a type import can fail a test too, so the walk follows it as a whole-module edge.
    if (this.bindings) for (const edge of graph.edges) {
      if (edge.kind === "asset" || (edge.kind === "type-import" && this.runtimeTestSelection)) continue;
      const targets = this.runtimeForward.get(edge.from);
      if (targets) { if (!targets.includes(edge.to)) targets.push(edge.to); } else this.runtimeForward.set(edge.from, [edge.to]);
    }
    this.unresolved = graphResult.unresolved ?? [];
    this.referenceBlockers = new Map();
    this.fallbackSoFar = [];
    this.goListsRepository = undefined;
    this.readersNotSearched = new Set();
    this.sortedRepositoryFiles = options.repositoryFiles ? [...options.repositoryFiles].sort() : [];
    this.packageScripts = nestedPackageScripts(() => this.sortedRepositoryFiles, (paths) => paths.map((path) => this.readRepositoryFile?.(path)));
    this.compiledProjectCache = undefined;
    // One read per file per analysis, however many changed files ask who reads them.
    const read = options.readRepositoryFile;
    const contents = new Map<string, string | undefined>();
    this.readLargeFile = read && ((path: string) => read(path, MAX_SEARCH_BYTES));
    this.readRepositoryFile = read && ((path: string) => {
      if (!contents.has(path)) contents.set(path, read(path));
      return contents.get(path);
    });
    const referenceResolved = new Set([...(delta.analysis.referenceResolvedPaths ?? []), ...(profile.denoProject ? delta.analysis.denoVersionOnlyConfigs ?? [] : [])]);
    this.contentCleared = referenceResolved;
    this.selectionNeutral = new Set(delta.analysis.selectionNeutralPaths ?? []);
    this.dependencyLockfile = delta.analysis.dependencyLockfile;
    this.packageJsonSpecifiersOnly = delta.analysis.packageJsonSpecifiersOnly === true;
    this.specifiersOnlyManifests = new Set(delta.analysis.specifiersOnlyManifests ?? []);
    this.metadataOnlyManifests = new Set(delta.analysis.metadataOnlyManifests ?? []);
    this.denoVersionOnlyConfigs = new Set(profile.denoProject ? delta.analysis.denoVersionOnlyConfigs ?? [] : []);
    this.nestedNpmPackages = delta.analysis.nestedNpmPackages ?? {};
    this.droppedWithoutBin = new Set(delta.analysis.pnpmDroppedWithoutBin ?? []);
    this.exportsRemaps = new Map(Object.entries(delta.analysis.exportsRemaps ?? {}));
    this.pythonAssets = new Set(profile.pythonAssets);
    const adapterSources = new Set([...(profile.pythonSources ?? []), ...(profile.rustSources ?? []), ...(profile.zigSources ?? []), ...(profile.bloodSources ?? [])]);
    const changedImpacts: ChangedImpact[] = delta.files.map((file) => ({
      file,
      category: this.pythonAssets.has(file.path) && nodeByPath(graph, file.path)?.isAsset
        ? "asset" : classifyChangedFile(file, this.isTestFile, this.layout, options.repositoryFiles, referenceResolved, adapterSources),
      reasons: changedFileReasons(file),
    }));
    const evidence: ImpactEvidence[] = [];
    const riskSignals: ImpactRiskSignal[] = [];
    const changedPaths = delta.files.flatMap((file) => allChangePaths(file));
    const fallbackReasons: string[] = [
      ...(graphResult.adapterBlockers ?? []),
      ...testDiscoveryErrors(profile, changedPaths),
      ...(delta.analysis.workflowFallbackReasons ?? []),
    ];
    for (const message of delta.analysis.workflowFallbackReasons ?? []) {
      riskSignals.push({ level: "critical", reason: "WORKFLOW_GLOBAL", message });
    }
    if (profile.vueScope) {
      const scope = profile.vueScope;
      if (delta.files.some(file => allChangePaths(file).some(path => !inVuePackage(path, scope.packageRoot)))) fallbackReasons.push("Changes outside the declared Vue package require full validation");
      const setupDependencies = new Set((profile.vueSetupPaths ?? []).flatMap(path => [path, ...graph.transitiveDependenciesOf(path)]));
      if (delta.files.some(file => allChangePaths(file).some(path => setupDependencies.has(path)))) fallbackReasons.push("Vue suite configuration or shared setup dependency changed; full validation required");
    }
    // A file a Jest, Vitest or Angular configuration runs around every test, or one it imports, reaches every
    // test that configuration covers; nothing imports it, so the graph alone selected no tests (issues #139, #592).
    // A setup file reached only by one package's or Angular project's configuration runs around that directory's
    // tests alone, so the change selects those tests instead of the repository (#438); collected here, selected with the others.
    const setupScopes = new Map<string, { config: string; path: string }>();
    let setupFiles: ReadonlyMap<string, unknown> = new Map();
    if (this.readRepositoryFile && this.sortedRepositoryFiles.length > 0) {
      const changedPaths = [...new Set(delta.files.flatMap(allChangePaths))];
      const setup = runnerSetupFiles([...new Set([...this.sortedRepositoryFiles, ...changedPaths])], this.readRepositoryFile);
      setupFiles = setup.owners;
      if (changedPaths.length > 0) {
        for (const detail of setup.errors) {
          const message = `Angular test configuration could not be read (${detail}); full validation required`;
          if (fallbackReasons.includes(message)) continue;
          evidence.push(makeEvidence("CONFIG_GLOBAL", changedPaths[0]!, message));
          riskSignals.push({ level: "critical", reason: "CONFIG_GLOBAL", message, paths: changedPaths });
          fallbackReasons.push(message);
        }
      }
      let imported: Map<string, SetupOwner[]> | undefined;
      const importedBySetup = () => {
        if (imported) return imported;
        imported = new Map<string, SetupOwner[]>();
        for (const [file, fileOwners] of setup.owners) {
          for (const dependency of graph.transitiveDependenciesOf(file)) {
            let list = imported.get(dependency);
            if (!list) { list = []; imported.set(dependency, list); }
            for (const owner of fileOwners) list.push(owner);
          }
        }
        return imported;
      };
      // Where an `import type` edge cannot change a test's outcome (runtimeTestSelection), it cannot change
      // what a setup file does either. 2026-12-01 LobeHub replay h75: types-only files that vitest.config.mts's
      // setup reached through type imports put 8 of 19 commits on the full suite (CLI 0.3.31 had narrowed them).
      // A module a setup file only replaces (`vi.mock("@/auth", () => ({}))`) is not loaded by it either. 2027-01-02
      // LobeHub replay k111: that one mock put 10 of 40 commits on the full suite. Tests that import it keep their edges.
      const runtimeOnly = this.runtimeTestSelection && typeof graph.transitiveRuntimeDependentsOf === "function";
      const dedupeOwners = (list: readonly SetupOwner[]): SetupOwner[] => {
        const seen = new Set<string>();
        const out: SetupOwner[] = [];
        for (const owner of list) {
          const key = `${owner.config}\0${owner.scope ?? ""}\0${owner.scopeFixed ? "1" : "0"}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(owner);
        }
        return out;
      };
      const ownersForPath = (path: string): SetupOwner[] => {
        if (runtimeOnly) {
          const found: SetupOwner[] = [...(setup.runtimeOwners.get(path) ?? [])];
          if (setup.owners.has(path) || importedBySetup().has(path)) {
            for (const dependent of graph.transitiveRuntimeDependentsOf!(path, { replacedMocks: false })) {
              const depOwners = setup.runtimeOwners.get(dependent);
              if (depOwners) found.push(...depOwners);
            }
          }
          return dedupeOwners(found);
        }
        return dedupeOwners([...(setup.owners.get(path) ?? []), ...(importedBySetup().get(path) ?? [])]);
      };
      const known = this.knownTestPaths(profile, graph);
      for (const path of changedPaths) {
        const matchedOwners = ownersForPath(path);
        if (matchedOwners.length > 0) {
          let allScoped = true;
          for (const owner of matchedOwners) {
            const scope = owner.scopeFixed
              ? owner.scope
              : scopedConfigDirectory(owner.config, this.sortedRepositoryFiles, this.readRepositoryFile);
            if (scope !== undefined && known.some((test) => test.startsWith(`${scope}/`))) {
              if (!setupScopes.has(scope)) setupScopes.set(scope, { config: owner.config, path });
              continue;
            }
            allScoped = false;
            const message = `Test setup file or a module it imports changed: ${path} (setup from ${owner.config}); full validation required`;
            if (fallbackReasons.includes(message)) continue;
            evidence.push(makeEvidence("CONFIG_GLOBAL", path, message));
            riskSignals.push({ level: "critical", reason: "CONFIG_GLOBAL", message, paths: [path] });
            fallbackReasons.push(message);
          }
          if (allScoped) this.setupScopedPaths.add(path);
          continue;
        }
        if (setup.unreadable.length > 0 && isSourceFilePath(path) && !this.isTestFile(path)) {
          const message = `Test setup files in ${setup.unreadable.join(", ")} could not be read statically, so ${path} may be one; full validation required`;
          if (fallbackReasons.includes(message)) continue;
          evidence.push(makeEvidence("CONFIG_GLOBAL", path, message));
          riskSignals.push({ level: "critical", reason: "CONFIG_GLOBAL", message, paths: [path] });
          fallbackReasons.push(message);
        }
      }
    }
    this.rustUnnamedFiles = new Set();
    this.rustOutsideFiles = new Set();
    this.cargoLock = undefined;
    this.goModules = undefined;
    if (delta.analysis.goBaseModuleMetadataMissing) {
      const message = "Missing offline Go base module metadata requires full validation. Run go list -m -mod=readonly -json all with the base manifests.";
      riskSignals.push({ level: "critical", reason: "DEPENDENCY_MANIFEST", message, paths: ["go.mod"] });
      fallbackReasons.push(message);
    }
    const goChange = delta.analysis.goModuleChange;
    const goDependencies = profile.goModuleDependencies;
    if (goChange && goDependencies && profile.adapters?.some(adapter => adapter.id === "go")
      && goChange.modulePath === goDependencies.modulePath
      && Object.entries(goDependencies.versions).every(([path, version]) => goChange.versions[path] === version)
      && goChange.paths.every(path => delta.files.some(file => file.path === path && file.changeType === "modified"))) {
      this.goModules = {
        paths: new Set(goChange.paths),
        anchors: Object.entries(goDependencies.packages).filter(([, modules]) => modules.some(module => goChange.changed.includes(module))).map(([anchor]) => anchor),
      };
    }
    const lockChanged = delta.analysis.cargoLockChangedPackages;
    const lockPackages = profile.rustLockPackages;
    if (lockChanged && lockPackages && profile.rustRootFileReaders && profile.adapters?.some(adapter => adapter.id === "rust") && lockChanged.every(key => Object.hasOwn(lockPackages, key))) {
      this.cargoLock = { manifests: lockChanged.map(key => lockPackages[key]!), paths: new Set(["Cargo.lock", ...(delta.analysis.cargoManifestPinsOnly ? ["Cargo.toml"] : [])]) };
    }
    if (profile.adapters?.length === 1 && profile.adapters[0]!.id === "rust" && profile.rustManifestDirectories && !profile.rustDocumentationReaders?.length) {
      // A build script that declares no inputs, or code DiffCI could not scan, may read any file: then
      // every such file keeps the full suite, as before. A deleted file's former readers are not
      // visible at HEAD, so it does too.
      const assets = new Set(profile.rustAssets ?? []);
      for (const file of delta.files) for (const path of allChangePaths(file)) {
        const present = file.changeType !== "deleted" && !(path === file.oldPath && file.changeType === "renamed") && (options.repositoryFiles?.has(path) ?? false);
        if (!present || !outsideRustPackages(path, profile.rustManifestDirectories, { documentation: true })) continue;
        this.rustOutsideFiles.add(path);
        if (!assets.has(path) && outsideRustPackages(path, profile.rustManifestDirectories)) this.rustUnnamedFiles.add(path);
      }
    }
    if (profile.adapters?.some(adapter => adapter.id === "rust")) {
      const modeledPaths = new Set([...(profile.rustSources ?? []), ...(profile.rustAssets ?? []), ...this.rustUnnamedFiles]);
      // Documentation follows the shared classification (as for the other adapters) unless Rust code
      // includes it (then it is a modelled asset), names it, or a workspace build script could read it.
      const documentation = (path: string) => !profile.rustDocumentationReaders?.length
        && (this.layout.isDocumentationPath(path) || isAgentConfigurationPath(path));
      const unmodeledPaths = [...new Set(delta.files.flatMap(allChangePaths))]
        .filter(path => !this.cargoLock?.paths.has(path) && (path === "Cargo.toml" || /(?:^|\/)Cargo\.lock$/.test(path) || (!modeledPaths.has(path) && !documentation(path))));
      if (unmodeledPaths.length) fallbackReasons.push(`Rust runtime inputs outside crate metadata or workspace configuration require full validation: ${unmodeledPaths.slice(0, 20).join(", ")}`);
    }
    if (profile.adapters?.some(adapter => adapter.id === "zig")) {
      // A Zig test can open any file at run time (`std.fs.cwd().openFile`), and build.zig decides what is
      // compiled. Only the files the Zig adapter modelled from build.zig and the import graph are known (#456).
      const modeledPaths = new Set([...(profile.zigSources ?? []), ...(profile.zigAssets ?? [])]);
      const unmodeledPaths = [...new Set(delta.files.flatMap(allChangePaths))]
        .filter(path => !modeledPaths.has(path) && !this.layout.isDocumentationPath(path) && !isAgentConfigurationPath(path));
      if (unmodeledPaths.length) fallbackReasons.push(`Zig runtime inputs outside the build.zig module graph require full validation: ${unmodeledPaths.slice(0, 20).join(", ")}`);
    }
    if (profile.adapters?.some(adapter => adapter.id === "blood")) {
      // A Blood test can open any file at run time (`std.sys.Fs`), and a package can compile C beside its
      // Blood sources. Only the sources of the workspace's packages are modelled.
      const modeledPaths = new Set(profile.bloodSources ?? []);
      const unmodeledPaths = [...new Set(delta.files.flatMap(allChangePaths))]
        .filter(path => !modeledPaths.has(path) && !this.layout.isDocumentationPath(path) && !isAgentConfigurationPath(path));
      if (unmodeledPaths.length) fallbackReasons.push(`Blood runtime inputs outside the workspace's package sources require full validation: ${unmodeledPaths.slice(0, 20).join(", ")}`);
    }
    const hasGoAdapter = profile.adapters?.some(adapter => adapter.id === "go");
    this.goEmbedPaths = new Set(hasGoAdapter ? profile.goDependencyPaths?.embeds : []);
    const goPackageTestDataOwner = hasGoAdapter ? this.mapGoPackageTestData(delta, profile) : new Map<string, string>();
    let goCrossLanguageSources = new Set<string>();
    if (hasGoAdapter) {
      // go list models package sources and embeds, not arbitrary runtime reads. Neither a
      // familiar extension/directory nor membership in another adapter's graph proves ownership.
      // Check both identities of renames/copies, including files absent from the HEAD inventory.
      // Missing metadata in older cached profiles deliberately fails closed as well.
      const modeledPaths = new Set([...(profile.goDependencyPaths?.sources ?? []), ...this.goEmbedPaths]);
      // `go.crossLanguage` (#77): the repository declares in `inputs` every way Go reaches its JavaScript, so
      // JS/TS source the graph models is not an unknown Go runtime input. Other files (schemas, assets,
      // deleted or renamed-away sources the graph no longer holds) stay unknown.
      const crossLanguage = profile.diffciConfig?.go?.crossLanguage;
      const jsSources = crossLanguage
        ? new Set(graphResult.graph.nodes.filter(node => node.isSource && /\.(?:[cm]?[jt]sx?|vue)$/.test(node.path)).map(node => node.path))
        : new Set<string>();
      const goChangedPaths = [...new Set(delta.files.flatMap(allChangePaths))];
      for (const path of goChangedPaths) {
        if (jsSources.has(path)) evidence.push(makeEvidence("DECLARED_INPUT", path, `${path} reaches Go only through declared inputs: ${crossLanguage!.because} (diffci.json go.crossLanguage)`));
      }
      const unmodeledPaths = goChangedPaths
        .filter(path => !this.goModules?.paths.has(path) && !modeledPaths.has(path) && !goPackageTestDataOwner.has(path) && !jsSources.has(path)
          // Its readers are searched with the other changed files below (#626).
          && !(this.isChangelogNote(path) && !this.goMayListRepository()));
      if (unmodeledPaths.length) fallbackReasons.push(`Go runtime inputs outside source/embed metadata require full validation: ${unmodeledPaths.slice(0, 20).join(", ")}`);
      goCrossLanguageSources = jsSources;
    }
    // JS/TS sources under `_`/`.` directories (`__tests__/`, Next.js `_app.tsx`) are excluded only from Go's own
    // package discovery; with `go.crossLanguage` the graph models them like any other JS source (#77).
    if (hasGoAdapter && delta.files.some(file => allChangePaths(file).some(path => isGoDiscoveryIgnoredPath(path) && !goPackageTestDataOwner.has(path) && !goCrossLanguageSources.has(path)))) {
      fallbackReasons.push("Changes in Go discovery-excluded paths require full validation, including runtime test data");
    }
    const excludedGoRoots = profile.goExcludedModuleRoots ?? [];
    if (delta.files.some(file => allChangePaths(file).some(path => excludedGoRoots.some(root => path.startsWith(root))))) {
      fallbackReasons.push("Changes in a Go module outside the declared root-module scope require full validation");
    }
    for (const file of delta.files) {
      if (allChangePaths(file).some((path) => !this.goModules?.paths.has(path) && /(?:^|\/)(?:diffci\.json|go\.(?:mod|sum|work)|go\.work\.sum|(?:vite|vue|nuxt)\.config\.[^/]+)$/.test(path))) {
        fallbackReasons.push(`Language/framework configuration changed: ${file.path}`);
      }
    }

    // Declared inputs (2026-11-05): a changed path a declaration names, with at least one test behind it,
    // is covered - its tests are selected below instead of the unknown-file or database/infrastructure
    // fallback. A declaration whose tests match nothing is stale and falls back.
    for (const path of new Set(delta.files.flatMap(allChangePaths))) {
      const tests = this.declaredTests(path, profile, graph);
      // A declared non-input (selectsNoTests) covers the reader gap with no tests; an `inputs` entry
      // for the same path wins, since it names tests to run.
      const noTests = tests === undefined ? declaredNoTests(path, profile) : undefined;
      if (noTests) {
        this.declaredCovered.add(path);
        evidence.push(makeEvidence("DECLARED_INPUT", path, `${path} selects no tests: ${noTests.because} (diffci.json selectsNoTests)`));
        continue;
      }
      if (tests === undefined) continue;
      if (tests.length > 0) { this.declaredCovered.add(path); continue; }
      const message = `Declared input ${path} selects no tests; full validation required`;
      riskSignals.push({ level: "critical", reason: "DECLARED_INPUT", message, paths: [path] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
    }

    this.applyGlobalRiskRules(delta, riskSignals, fallbackReasons);

    // Stage 1B fix (2026-08-21, docs/research/2026-08-21-stage1b-*.md): refine the graph's raw,
    // delta-independent confidence to THIS delta's changed files - see refineConfidenceForDelta()'s doc
    // comment in graph.ts for the full reasoning and what is (and is deliberately NOT) narrowed.
    // A blocker confined to package directories names itself only when this delta reaches one of them.
    // A script outside every Cargo package is confined to its top-level folder (graph.ts): a change to it
    // reaches Rust only through the sources naming it, which are selected above (#463). Asset routing
    // covers named ones; changed files of other kinds still reach their folder's blockers.
    const blockerPaths = changedPaths.filter((path) => !this.rustOutsideFiles.has(path));
    // A deleted Android resource has no node: its project's file stands for it, so blockers it reaches still apply.
    for (const path of changedPaths) {
      const owner = hasNode(graph, path) ? undefined : androidResourceOwner(path, profile) || removedJvmOwner(path, graph, profile, this.repositoryFiles);
      if (owner) blockerPaths.push(owner);
    }
    const reachedScopedBlockers = relevantScopedAdapterBlockers(graphResult, blockerPaths);
    for (const blocker of reachedScopedBlockers) {
      if (!fallbackReasons.includes(blocker.reason)) fallbackReasons.push(blocker.reason);
    }
    if (reachedScopedBlockers.length) {
      const paths = [...new Set(reachedScopedBlockers.flatMap((blocker) => [...blocker.directories, ...(blocker.leafDirectories ?? [])]))].sort();
      riskSignals.push({
        level: "critical",
        reason: "SCOPED_ADAPTER_BLOCKER",
        message: `Reached confined relationship${reachedScopedBlockers.length === 1 ? "" : "s"}: ${reachedScopedBlockers.map((blocker) => blocker.reason).join("; ")}`,
        paths,
      });
    }
    const effectiveGraphConfidence = refineConfidenceForDelta(graphResult, blockerPaths);

    if (effectiveGraphConfidence === "UNSAFE") {
      const messages = explainUnsafeConfidenceForDelta(graphResult, blockerPaths);
      const message = messages.join("; ");
      riskSignals.push({ level: "critical", reason: "GRAPH_CONFIDENCE_UNSAFE", message });
      for (const reason of messages) if (!fallbackReasons.includes(reason)) fallbackReasons.push(reason);
    }

    // Phase 01 F1 (2026-08-26): a repository that declares a test framework and in which discovery
    // found no test file at all is a repository whose test layout the engine does not understand.
    // Every downstream consumer reads an empty selection as "nothing needs to run", so without this
    // the engine is at its most confident exactly where it is most blind. Measured on immerjs/immer,
    // whose entire `__tests__/` suite was invisible: graph confidence COMPLETE, 5 of 5 commits
    // SELECTIVE, zero tests. Fails closed to FULL instead.
    if (profile.testUniverse?.blindSpot === true) {
      // A language adapter (Go, Maven, pytest, Cargo) declares its runner without a package.json framework.
      const declared = [...profile.testUniverse.declaredFrameworks, ...(profile.testUniverse.adapterRunners ?? [])].join(", ");
      const message = `Repository declares ${declared} but no test files were discovered; full validation required`;
      riskSignals.push({ level: "critical", reason: "TEST_UNIVERSE_EMPTY", message });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
    }

    if (delta.files.length === 0) {
      riskSignals.push({ level: "info", reason: "EMPTY_DELTA", message: "Empty delta; nothing to analyze" });
    }

    const affectedSources = new Map<string, ImpactEvidence[]>();
    const affectedAssets = new Map<string, ImpactEvidence[]>();
    const affectedEntryPoints = new Map<string, EntryPointImpact>();
    const affectedTests = new Map<string, TestImpact>();
    const affectedScripts = new Map<string, ImpactEvidence[]>();

    this.fallbackSoFar = fallbackReasons;
    for (const changedImpact of changedImpacts) {
      for (const path of allChangePaths(changedImpact.file)) {
        this.processChangedPath(path, changedImpact, graph, profile, affectedSources, affectedAssets, affectedEntryPoints, affectedTests, affectedScripts, evidence, riskSignals, fallbackReasons);
      }
    }

    // Settings readers need not import the settings module. Keep explicit importers from the
    // ordinary walk above and retain the Django full-validation blocker for execution.
    if (profile.djangoSettings) for (const path of changedPaths) {
      const settings = djangoSettingsImpact(path, delta.analysis, profile);
      if (!settings) continue;
      for (const reason of settings.reasons) {
        fallbackReasons.push(`Django settings change in ${path} requires full validation (${reason})`);
      }
      for (const test of settings.tests) this.addAffectedTest(path, test, graph, affectedTests, "SETUP_FILE_SCOPE", evidence);
      for (const { file, name, because } of settings.readers) {
        evidence.push(makeEvidence("DECLARED_INPUT", path, `${file} reads Django setting ${name} from ${path} (${because})`, file));
        this.processSourceChange(file, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, undefined, path);
        if (this.isTestFile(file)) this.addAffectedTest(path, file, graph, affectedTests, "DEPENDENCY", evidence);
      }
    }

    this.collectHelperDirectoryTests(changedPaths, graph, profile, affectedTests, evidence, fallbackReasons.length > 0);
    this.collectTestScriptAdditions(delta, graph, affectedTests, evidence, riskSignals, fallbackReasons);
    this.collectDependencyChangeTests(delta, graphResult, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, riskSignals, fallbackReasons);
    this.handleStructuralNextLayout(changedImpacts, profile, affectedEntryPoints, affectedSources, evidence);
    this.handleAddedEntryPoints(delta, affectedEntryPoints, affectedSources, affectedTests, evidence, fallbackReasons);
    this.collectRouteVisitTests(profile, graph, affectedEntryPoints, affectedTests, evidence);
    this.collectAlwaysRunTests(profile, graph, affectedTests, evidence, graphResult.profile.vueRuntimeAlwaysRunPaths ?? []);
    this.collectComputedImportTests(graphResult, graph, changedImpacts, affectedTests, evidence, riskSignals, fallbackReasons);
    this.collectUnmappedPackageTests(graphResult, graph, changedImpacts, affectedTests, evidence);
    this.collectRepositoryListingTests(delta, graph, affectedTests, evidence);
    if (setupScopes.size > 0) {
      const known = this.knownTestPaths(profile, graph);
      for (const [directory, { config, path }] of [...setupScopes].sort(([left], [right]) => left.localeCompare(right))) {
        const tests = known.filter((test) => test.startsWith(`${directory}/`));
        for (const test of tests) this.addAffectedTest(path, test, graph, affectedTests, "SETUP_FILE_SCOPE", evidence);
        evidence.push(makeEvidence("SETUP_FILE_SCOPE", path, `${path} is reached by the test setup of ${config}; the ${tests.length} test(s) under ${directory} that run it are selected`));
      }
    }

    const readingConfigs = this.collectReadingConfigSuites(profile, graph, new Set(changedPaths), setupFiles, affectedSources, affectedTests, evidence, fallbackReasons);
    this.collectWholePackageSuites(profile, graph, [...changedPaths, ...affectedSources.keys(), ...affectedAssets.keys(), ...affectedTests.keys()], affectedTests, evidence);

    // Changed-test self-selection invariant (2026-08-24): every executable directly-changed test
    // (added / modified / renamed-destination / copied-destination) MUST be present in the final
    // selected-test set. This is a defense-in-depth guard over the traversal above so a selection
    // regression cannot silently authorize a SAFE_TO_PROPOSE that would skip a just-edited test.
    const directlyChangedTests = directlyChangedExecutableTests(delta, this.isTestFile);
    const selectedTestPaths = new Set(affectedTests.keys());
    const missingSelectedTests = directlyChangedTests.filter((t) => !selectedTestPaths.has(t));
    if (missingSelectedTests.length > 0) {
      const message = `Changed test selection invariant violated: ${missingSelectedTests.length} directly changed test(s) not selected (${missingSelectedTests.join(", ")})`;
      riskSignals.push({ level: "critical", reason: "TEST_SELECTION_INVARIANT", message, paths: missingSelectedTests });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
    }

    // The same blind spot inside one workspace package (2026-11-09, Sentry): node-integration-tests runs
    // `vitest run` on `./**/test.ts` from a vite.config.ts DiffCI does not read, so its 277 tests were plain
    // source. A change reaching that package selected none of them, not even the changed one. A changed or
    // affected file inside a package whose own test script runs a framework with no discovered test falls back.
    for (const { packageRoot, profile: child } of profile.workspaceTestPackages ?? []) {
      if (child.testUniverse?.blindSpot !== true) continue;
      const prefix = `${packageRoot}/`;
      const reached = [...changedPaths, ...affectedSources.keys(), ...affectedTests.keys()].some((path) => path.startsWith(prefix));
      if (!reached) continue;
      const message = `Workspace package ${packageRoot} declares ${child.testUniverse.declaredFrameworks.join(", ")} but no test files were discovered in it; full validation required`;
      riskSignals.push({ level: "critical", reason: "WORKSPACE_TEST_UNIVERSE_EMPTY", message });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
    }

    // A source outside a workspace can still reach one of its tests. Once traversal has shown that
    // relationship, the workspace's own incomplete runner declaration is relevant and must fall back.
    // Conversely, a shared helper in an unrelated package must not veto this package's selection.
    const discoveryReach = [...new Set([...changedPaths, ...affectedSources.keys(), ...affectedTests.keys()])];
    for (const reason of testDiscoveryErrors(profile, discoveryReach, discoveryReach.filter((path) => !readingConfigs.has(path)))) {
      if (!fallbackReasons.includes(reason)) fallbackReasons.push(reason);
    }

    // 2026-10-21: affected tests that `npm test` never runs are not part of the full suite, so they are
    // reported beside the selection rather than inside it (src/repo/script-universe.ts). They have
    // already satisfied the changed-test invariant above and are still meant to be run.
    const fullSuite = this.fullSuiteUniverse(profile, graph);
    const testsOutsideFullSuite: TestImpact[] = [];
    if (fullSuite?.complete) {
      const inside = new Set(fullSuite.tests);
      for (const [path, impact] of affectedTests) {
        if (inside.has(path)) continue;
        testsOutsideFullSuite.push(impact);
        affectedTests.delete(path);
        evidence.push(makeEvidence("OUTSIDE_FULL_SUITE", path, `${path} is not run by the test script; reported outside the full suite`));
      }
    }

    // Android instrumented tests need a device, so no unit-test command covers them either (#586).
    const instrumented = new Set(profile.instrumentedTests ?? []);
    for (const [path, impact] of affectedTests) {
      if (!instrumented.has(path)) continue;
      testsOutsideFullSuite.push(impact);
      affectedTests.delete(path);
      evidence.push(makeEvidence("OUTSIDE_FULL_SUITE", path, `${path} is an Android instrumented test and needs a device or emulator; reported outside the unit tests`));
    }

    if (this.readersNotSearched.size > 0) {
      const paths = [...this.readersNotSearched].sort();
      riskSignals.push({ level: "info", reason: "READERS_NOT_SEARCHED", message: `Readers of ${paths.length} changed file(s) were not searched because full validation was already required`, paths: paths.slice(0, 20) });
    }
    const fallbackRequired = effectiveGraphConfidence === "UNSAFE" || fallbackReasons.length > 0;
    const analysisStatus: ImpactResult["analysisStatus"] = fallbackRequired ? "FALLBACK" : "SAFE_TO_PROPOSE";
    const dedupedRiskSignals = Array.from(
      new Map(riskSignals.map((s) => [s.reason, s])).values(),
    ).sort((a, b) => a.reason.localeCompare(b.reason));

    const suiteTests = fullSuite?.complete || instrumented.size
      ? (fullSuite?.complete ? fullSuite.tests : profile.testFilePaths).filter((path) => !instrumented.has(path))
      : undefined;
    return {
      changedFiles: changedImpacts,
      affectedSourceFiles: Array.from(affectedSources.keys()).sort(),
      affectedAssets: Array.from(affectedAssets.keys()).sort(),
      affectedTests: Array.from(affectedTests.values()).sort((a, b) => a.path.localeCompare(b.path)),
      ...(suiteTests ? {
        fullSuiteTestCount: suiteTests.length,
        fullSuiteTests: suiteTests,
        testsOutsideFullSuite: testsOutsideFullSuite.sort((a, b) => a.path.localeCompare(b.path)),
      } : {}),
      ...(this.testPhases.size ? { testPhases: [...this.testPhases].sort() } : {}),
      ...(delta.analysis.workflowTestCommands?.length ? { workflowTestCommands: delta.analysis.workflowTestCommands } : {}),
      affectedEntryPoints: Array.from(affectedEntryPoints.values()).sort((a, b) => a.path.localeCompare(b.path)),
      affectedScripts: Array.from(affectedScripts.keys()).sort(),
      riskSignals: dedupedRiskSignals,
      fallbackRequired,
      fallbackReasons,
      ...(fallbackRequired && this.referenceBlockers.size ? { fallbackDetails: this.fallbackDetails(fallbackReasons) } : {}),
      analysisStatus,
      effectiveGraphConfidence,
      evidence: evidence.sort((a, b) => { const c = a.changedFile.localeCompare(b.changedFile); if (c !== 0) return c; return a.message.localeCompare(b.message); }),
      performance: { durationMs: Number(process.hrtime.bigint() - start) / 1_000_000 },
    };
  }

  /** Blockers of each file a fallback reason names, at most 20 files and 10 blockers each. */
  private fallbackDetails(fallbackReasons: readonly string[]): Record<string, string[]> {
    const details: Record<string, string[]> = {};
    for (const [path, blockers] of [...this.referenceBlockers].sort(([a], [b]) => a.localeCompare(b))) {
      if (Object.keys(details).length >= 20) break;
      if (fallbackReasons.some((reason) => reason.includes(path))) details[path] = blockers.slice(0, 10);
    }
    return details;
  }

  private applyGlobalRiskRules(delta: GitDelta, riskSignals: ImpactRiskSignal[], fallbackReasons: string[]): void {
    type SignalKey = keyof NonNullable<GitDelta["analysis"]["signalPaths"]>;
    const reasons: Array<{ reason: ImpactReason; message: string; signal: SignalKey; check: (a: GitDelta["analysis"]) => boolean }> = [
      { reason: "CONFIG_GLOBAL", message: "Configuration file(s) changed; full validation required", signal: "config", check: (a) => a.configChanged },
      { reason: "DEPENDENCY_MANIFEST", message: "Dependency manifest changed; full validation required", signal: "dependencyManifest", check: (a) => a.dependencyManifestChanged },
      { reason: "LOCKFILE_GLOBAL", message: "Lockfile changed; full validation required", signal: "lockfile", check: (a) => a.lockfileChanged },
      { reason: "WORKFLOW_GLOBAL", message: "CI workflow definition(s) changed; full validation required", signal: "workflow", check: (a) => a.workflowChanged },
      { reason: "INFRASTRUCTURE_GLOBAL", message: "Infrastructure definition(s) changed; full validation required", signal: "infrastructure", check: (a) => a.infrastructureChanged },
      { reason: "DATABASE_GLOBAL", message: "Database definition(s) changed; full validation required", signal: "database", check: (a) => a.databaseChanged },
    ];
    for (const rule of reasons) {
      if (rule.check(delta.analysis)) {
        // The stable sentence stays a prefix, so consumers that categorise by it keep working; the
        // files that triggered it follow (2026-10-21).
        let paths = delta.analysis.signalPaths?.[rule.signal] ?? [];
        if (paths.length && this.goModules && (rule.signal === "config" || rule.signal === "dependencyManifest" || rule.signal === "lockfile")) {
          paths = paths.filter(path => !this.goModules!.paths.has(path));
          if (!paths.length) continue;
        }
        if (rule.signal === "infrastructure" && paths.length > 0 && this.workerConfigsOutsideSuite()) {
          // A wrangler config cannot reach a suite that never runs a Worker; processChangedPath resolves
          // its readers instead (2026-10-29).
          paths = paths.filter((path) => !isWorkerConfig(path));
          if (paths.length === 0) continue;
        }
        if (rule.signal === "config" && paths.length > 0) {
          // A tool configuration we can name is reported by name, not folded into the generic sentence,
          // so a reader sees which file decided the full run (issue #142).
          const named = paths.filter((path) => toolConfigurationSubject(path) !== undefined);
          if (named.length > 0) {
            for (const path of named) {
              const message = `Tool configuration changed: ${toolConfigurationSubject(path)} (${path}); full validation required`;
              riskSignals.push({ level: "critical", reason: "CONFIG_GLOBAL", message, paths: [path] });
              if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
            }
            paths = paths.filter((path) => toolConfigurationSubject(path) === undefined);
            if (paths.length === 0) continue;
          }
        }
        if ((rule.signal === "infrastructure" || rule.signal === "database") && paths.length > 0) {
          // A database or deployment definition the repository declared inputs for selects those tests in
          // processChangedPath. Configuration, manifests, lockfiles and workflows stay global (2026-11-05).
          paths = paths.filter((path) => !this.declaredCovered.has(path));
          if (paths.length === 0) continue;
        }
        let message = paths.length === 0 ? rule.message
          : `${rule.message}: ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` (+${paths.length - 5} more)` : ""}`;
        if (rule.signal === "lockfile" && paths.includes("yarn.lock") && delta.analysis.unsupportedYarnRootField) {
          message += ` (unsupported root manifest field: ${delta.analysis.unsupportedYarnRootField})`;
        }
        riskSignals.push({ level: "critical", reason: rule.reason, message, ...(paths.length ? { paths: [...paths] } : {}) });
        if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      }
    }
  }

  /** A test file a test-list edit added to the test script now runs as part of the suite, whether or
   * not it changed (src/git/git-diff.ts, testListEdit). One that is missing at HEAD would make the
   * script fail, so it falls back. */
  private collectTestScriptAdditions(delta: GitDelta, graph: DependencyGraph, affectedTests: Map<string, TestImpact>, evidence: ImpactEvidence[], riskSignals: ImpactRiskSignal[], fallbackReasons: string[]): void {
    for (const path of delta.analysis.testScriptAddedPaths ?? []) {
      if (this.repositoryFiles && !this.repositoryFiles.has(path)) {
        const message = `package.json test script now lists ${path}, which does not exist; full validation required`;
        riskSignals.push({ level: "critical", reason: "DEPENDENCY_MANIFEST", message, paths: ["package.json"] });
        if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
        continue;
      }
      this.addAffectedTest("package.json", path, graph, affectedTests, "NEW_TEST_FILE", evidence);
      evidence.push(makeEvidence("NEW_TEST_FILE", "package.json", `package.json test script now runs ${path}`, path));
    }
  }

  /**
   * Selects the tests that load each direct dependency whose installed tree changed
   * (GitDeltaAnalysis.changedDependencies, 2026-10-28). A package reaches a test only by being loaded:
   * imported by graph code, which selects the importer's dependent tests; imported by code outside the
   * graph, whose own readers are resolved by reference; or loaded by tooling, which this cannot see.
   * So the change falls back when no repository code imports the package (a CLI, a plugin, `@types/*`),
   * when a test-closure script names it, or when a file tooling loads implicitly names it (a config
   * that registers a plugin or a preset).
   */
  private collectDependencyChangeTests(
    delta: GitDelta,
    graphResult: DependencyGraphResult,
    profile: RepositoryProfile,
    affectedSources: Map<string, ImpactEvidence[]>,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    affectedScripts: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
    riskSignals: ImpactRiskSignal[],
    fallbackReasons: string[],
  ): void {
    const packages = delta.analysis.changedDependencies;
    if (!packages || packages.length === 0) return;
    const { graph } = graphResult;
    const yarnCandidates = delta.analysis.dependencyLockfile === "yarn.lock";
    const nestedNpm = Object.entries(delta.analysis.nestedNpmPackages ?? {});
    // An example or tool package no test reaches: nothing it installs can change a test (its lockfile's
    // readers are still resolved in processChangedPath).
    if (nestedNpm.length > 0 && this.repositoryFiles && nestedNpm.every(([dir]) => this.testReachedFrom(dir, graph) === undefined)) return;
    const changedFile = delta.analysis.dependencyLockfile ?? (nestedNpm.length > 0 ? `${nestedNpm[0]![0]}/package.json` : "package.json");
    const dependencyChange = (name: string) => yarnCandidates
      ? `Dependency ${name} may be affected by the Yarn lockfile change` : `Dependency ${name} changed`;
    const fail = (message: string) => {
      riskSignals.push({ level: "critical", reason: "DEPENDENCY_MANIFEST", message, paths: [changedFile] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
    };
    // Typecheck and build tasks still see a dependency change (planner globalRiskTriggers).
    riskSignals.push({ level: "info", reason: "DEPENDENCY_MANIFEST", message: yarnCandidates
      ? `Dependencies potentially affected by Yarn lockfile change: ${packages.join(", ")}`
      : `Dependencies changed: ${packages.join(", ")}`, paths: [changedFile] });
    if (!this.repositoryFiles || !this.readRepositoryFile) {
      fail(`${yarnCandidates ? "Potential dependency impact" : "Dependency change"} (${packages.join(", ")}) cannot be traced without repository contents; full validation required`);
      return;
    }
    // Astro's `astro:*` namespace (`astro:content`, `astro:assets`) is served by the framework, never installed (#439).
    const isInstalledPackage = (ref: { specifier: string }) => !ref.specifier.startsWith("astro:");
    const packageRoot = (specifier: string) => {
      const parts = specifier.split("/");
      return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
    };
    const workspaceTrees = delta.analysis.workspaceTrees;
    if (yarnCandidates && !workspaceTrees) {
      // Yarn's node-modules linkers can hoist packages that repository code imports without declaring them.
      // All-root widening covers peers, but cannot attribute these additional importers to a root.
      const undeclared = [...new Set(graphResult.references.filter((ref) => ref.resolution === "external-package" && isInstalledPackage(ref))
        .map((ref) => packageRoot(ref.specifier)).filter((name) => !packages.includes(name)))].sort();
      if (undeclared.length) fail(`Yarn lockfile changed and repository imports undeclared dependencies (${undeclared.join(", ")}); full validation required`);
    }
    if (delta.analysis.dependencyLockfile === "pnpm-lock.yaml" || workspaceTrees) {
      // Hoisting can expose transitive packages outside their declaring workspace.
      // In a workspace (2026-11-27) a file resolves the packages its own workspace package or an enclosing
      // one declares, the root included, so each import is checked against those importers.
      const rootDeclared = new Set([...profile.packageJson.dependencies, ...profile.packageJson.devDependencies]);
      const importers = delta.analysis.dependencyImporters;
      const declaredFor = (file: string) => importers
        ? new Set(Object.entries(importers).filter(([dir]) => dir === "." || file.startsWith(`${dir}/`)).flatMap(([, names]) => names))
        : rootDeclared;
      // Only an undeclared package whose installed tree this change may have moved can behave differently
      // (pnpmChangedTrees, #439); one the lockfile left alone, or never installed, loads the same files.
      const trees = workspaceTrees?.moved ?? delta.analysis.pnpmChangedTrees;
      const moved = trees ? new Set(trees) : undefined;
      const undeclared = [...new Set(graphResult.references.filter((ref) => ref.resolution === "external-package" && isInstalledPackage(ref) && !declaredFor(ref.importer).has(packageRoot(ref.specifier)))
        .map((ref) => packageRoot(ref.specifier)).filter((name) => !moved || moved.has(name)))].sort();
      const subject = workspaceTrees ? changedFile : "pnpm lockfile";
      if (undeclared.length) fail(`${subject} changed and repository imports undeclared dependencies (${undeclared.join(", ")}); full validation required`);
    }
    if (!delta.analysis.dependencyLockfile && delta.files.some((file) => file.path === "package-lock.json")) {
      // npm hoists transitive packages to the root node_modules, where repository code can import them
      // without declaring them. Attribution reaches only declared roots, so such an import is not covered.
      const declared = new Set([...profile.packageJson.dependencies, ...profile.packageJson.devDependencies, ...packages]);
      // Only an undeclared package whose installed tree this change moved can behave differently
      // (npmChangedTrees, 2026-11-24); one the lockfile left alone, or never installed, loads the same files.
      const moved = delta.analysis.npmChangedTrees ? new Set(delta.analysis.npmChangedTrees) : undefined;
      const undeclared = [...new Set(graphResult.references.filter((ref) => ref.resolution === "external-package" && isInstalledPackage(ref))
        .map((ref) => packageRoot(ref.specifier)).filter((name) => !declared.has(name) && (!moved || moved.has(name))))].sort();
      if (undeclared.length) fail(`npm lockfile changed and repository imports undeclared dependencies (${undeclared.join(", ")}); full validation required`);
    }
    for (const [dir, { declared, moved }] of nestedNpm) {
      // As for the root's lockfile above: a hoisted package the code imports without declaring it.
      const undeclared = [...new Set(graphResult.references.filter((ref) => ref.resolution === "external-package" && ref.importer.startsWith(`${dir}/`) && isInstalledPackage(ref))
        .map((ref) => packageRoot(ref.specifier)).filter((name) => !declared.includes(name) && moved.includes(name)))].sort();
      if (undeclared.length) fail(`${dir}/package-lock.json changed and the package imports undeclared dependencies (${undeclared.join(", ")}); full validation required`);
    }
    const scripts = profile.packageJson.scripts;
    const closureBodies = [...testScriptClosure(scripts)].map((name) => scripts[name] ?? "");
    // A workspace package's script reaches the suite only when a test command can run it (#504):
    // its own test lifecycle under `pnpm -r test` or `turbo test`, a script or Turbo task the root's
    // test closure names, and what Turbo runs before those (testReachableWorkspaceScripts). Every script
    // of every workspace importer still counts (2026-11-27) when that cannot be told: Nx or Lerna, a
    // nested or unreadable turbo.json, or a runner invoked with a variable.
    const manifests: WorkspaceScripts[] = [];
    let allScripts: string[] = [];
    for (const dir of Object.keys(delta.analysis.dependencyImporters ?? {})) {
      let manifest: unknown;
      try { manifest = JSON.parse(this.readRepositoryFile(dir === "." ? "package.json" : `${dir}/package.json`) ?? ""); } catch { manifest = undefined; }
      const workspaceScriptRecord = manifest && typeof manifest === "object" ? (manifest as { scripts?: unknown }).scripts : undefined;
      if (!manifest || typeof manifest !== "object" || (workspaceScriptRecord !== undefined && (!workspaceScriptRecord || typeof workspaceScriptRecord !== "object"))) {
        fail(`Dependency change (${packages.join(", ")}) and ${dir}/package.json cannot be read; full validation required`);
        return;
      }
      const record = manifest as Record<string, unknown>;
      const scriptBodies = Object.fromEntries(Object.entries(workspaceScriptRecord ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
      if (dir !== ".") allScripts = allScripts.concat(Object.values(scriptBodies));
      manifests.push({
        dir,
        ...(typeof record.name === "string" ? { name: record.name } : {}),
        scripts: scriptBodies,
        dependencies: ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
          .flatMap((field) => record[field] && typeof record[field] === "object" ? Object.keys(record[field] as object) : []),
      });
    }
    const taskRunnerUnmodelled = this.sortedRepositoryFiles.some((path) => /^(?:nx|lerna)\.json$/.test(posix.basename(path))
      || (posix.basename(path) === "turbo.json" && path !== "turbo.json"));
    let turbo: TurboTasks | undefined;
    let turboUnreadable = false;
    if (this.repositoryFiles.has("turbo.json")) {
      try {
        const parsed = JSON.parse(this.readRepositoryFile("turbo.json") ?? "") as { tasks?: unknown; pipeline?: unknown };
        const tasks = parsed.tasks ?? parsed.pipeline;
        if (!tasks || typeof tasks !== "object" || !Object.values(tasks).every((task) => task && typeof task === "object"
          && ((task as { dependsOn?: unknown }).dependsOn === undefined || (Array.isArray((task as { dependsOn?: unknown }).dependsOn) && ((task as { dependsOn: unknown[] }).dependsOn).every((entry) => typeof entry === "string"))))) turboUnreadable = true;
        else turbo = tasks as TurboTasks;
      } catch { turboUnreadable = true; }
    }
    const reachable = taskRunnerUnmodelled || turboUnreadable ? undefined
      : testReachableWorkspaceScripts(manifests, [...closureBodies, ...(delta.analysis.workflowTestCommands ?? []).map((entry) => entry.command)], turbo);
    if (workspaceTrees) {
      // A linked package with an implicit entry point can leave a gap between its dependency
      // importer and its consumers. Require the graph to have resolved local package imports. The root
      // counts too: a member can depend on it, and its link is missing before an install.
      const local = new Set(manifests.map((pkg) => pkg.name));
      const gap = graphResult.references.find((ref) => ref.resolution === "unresolved"
        || (ref.resolution === "external-package" && local.has(packageRoot(ref.specifier))));
      if (gap) {
        fail(`${changedFile} changed and ${gap.importer} has an unresolved import; full validation required`);
        return;
      }
    }
    // A nested npm package's tests run by its own `npm test`, which the root's test script need not name.
    const workspaceScripts = workspaceTrees || nestedNpm.length > 0 ? allScripts : reachable ?? allScripts;
    // A transitive package can also reach scripts, tooling or code outside the graph. It need
    // not have a direct importer of its own.
    const inspected = workspaceTrees ? new Set([...packages, ...workspaceTrees.inspect]) : packages;
    const loaders = this.filesLoadingChange();
    const loads = new Set(loaders);
    // Packages resolveUnimportedPackage traced through every file naming them or their executables.
    const traced = new Set<string>();
    for (const name of inspected) {
      const importers = [...new Set(graphResult.references
        .filter((ref) => ref.resolution === "external-package" && packageRoot(ref.specifier) === name && loads.has(ref.importer))
        .map((ref) => ref.importer))].sort();
      // Code outside the graph (a tsconfig `exclude`, a `.cjs` build script) can import the package as
      // plainly as graph code: spotlight's tsconfig excludes src/electron, whose main/index.ts imports
      // electron-updater, and electron-builder.cjs requires electron-builder (#504). Such an import makes
      // it a library like any imported one, so it takes the imported path below, where each of those
      // files must still resolve by reference, and test scripts, workspace scripts and tooling configs
      // naming it still fall back.
      const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const importsIt = new RegExp(`(?:\\bfrom|\\bimport|\\brequire\\s*\\()\\s*\\(?\\s*["'\`]${escapedName}(?:/[^"'\`]*)?["'\`]`);
      // A test outside the graph that imports it would only be resolved by reference, never selected, so
      // that case keeps the unimported path.
      const outsideImporters = importers.length === 0
        ? loaders.filter((path) => isSourceFilePath(path) && !hasNode(graph, path) && importsIt.test(this.readRepositoryFile!(path) ?? ""))
        : [];
      if (workspaceTrees && !packages.includes(name)) {
        if (outsideImporters.length) fail(`${changedFile} changed and ${outsideImporters[0]} imports undeclared dependency ${name}; full validation required`);
      } else if (importers.length === 0 && (outsideImporters.length === 0 || outsideImporters.some((path) => this.isTestFile(path)))) {
        const blocker = this.resolveUnimportedPackage(name, changedFile, closureBodies, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
        if (blocker) {
          evidence.push(makeEvidence("DEPENDENCY", changedFile, `${name}: ${blocker}`));
          fail(`${dependencyChange(name)} and no repository source imports it; full validation required`);
        } else traced.add(name);
        continue;
      }
      const quoted = new RegExp(`["'\`]${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:/[^"'\`]*)?["'\`]`);
      const bare = new RegExp(`(?:^|[\\s"'=])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s"'/@])`);
      if (closureBodies.some((body) => bare.test(body))) {
        fail(`${dependencyChange(name)} and the test script runs it; full validation required`);
        continue;
      }
      if (workspaceScripts.some((body) => bare.test(body))) {
        fail(`${dependencyChange(name)} and a workspace package script runs it; full validation required`);
        continue;
      }
      // A tooling config the repository declares selects no tests (a build-only `astro.config.mjs`) is not a
      // way the package reaches them, as for any other file that names it (#504).
      const toolingReaders = loaders.filter((path) => isImplicitlyLoadedFile(path) && !isLockfile(path) && compilerConfigNames(path, this.readRepositoryFile!(path) ?? "", quoted));
      for (const path of toolingReaders) {
        const declared = declaredNoTests(path, profile);
        if (declared) evidence.push(makeEvidence("DECLARED_INPUT", changedFile, `${path} names ${name} but selects no tests: ${declared.because} (diffci.json selectsNoTests)`, path));
      }
      const toolingReader = toolingReaders.find((path) => !declaredNoTests(path, profile));
      if (toolingReader) {
        fail(`${dependencyChange(name)} and ${toolingReader} loads it; full validation required`);
        continue;
      }
      for (const importer of importers) {
        evidence.push(makeEvidence("DEPENDENCY", changedFile, `${importer} imports ${yarnCandidates ? "potentially affected" : "changed"} dependency ${name}`, importer));
        if (this.isTestFile(importer)) this.addAffectedTest(changedFile, importer, graph, affectedTests, "DEPENDENCY", evidence);
        this.processSourceChange(importer, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
      }
      // Code outside the graph that loads the package reaches the suite only if something runs it.
      for (const path of loaders) {
        if (!isSourceFilePath(path) || hasNode(graph, path) || !quoted.test(this.readRepositoryFile(path) ?? "")) continue;
        // A file the repository declares affects no tests (selectsNoTests) is not a way the package reaches them
        // (2026-12-16: DentalPresence-style release scripts kept every CLI version pin bump at the full suite).
        const declared = declaredNoTests(path, profile);
        if (declared) {
          evidence.push(makeEvidence("DECLARED_INPUT", changedFile, `${path} names ${name} but selects no tests: ${declared.because} (diffci.json selectsNoTests)`, path));
          continue;
        }
        if (!this.resolveByReference(path, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence)) {
          fail(`${dependencyChange(name)} and ${path}, which loads it, is outside the dependency graph; full validation required`);
          break;
        }
      }
    }
    if (fallbackReasons.length > 0) return;
    this.collectUnimportedUses(delta, traced, changedFile, { test: closureBodies, workspace: workspaceScripts }, manifests, graph, profile,
      affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, fail);
  }

  /**
   * Selects the code that uses a package the lockfile change moved without importing it (#564): by running an
   * executable it installs, resolving or preloading it by name, or reading its installed files
   * (package-uses.ts). It covers transitive packages, which no import attributes, and imported ones, whose
   * importers were already selected. The change cannot narrow when a script or a file tooling loads uses one.
   */
  private collectUnimportedUses(
    delta: GitDelta,
    traced: ReadonlySet<string>,
    changedFile: string,
    scripts: { test: readonly string[]; workspace: readonly string[] },
    manifests: readonly WorkspaceScripts[],
    graph: DependencyGraph,
    profile: RepositoryProfile,
    affectedSources: Map<string, ImpactEvidence[]>,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    affectedScripts: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
    fail: (message: string) => void,
  ): void {
    const read = (path: string) => this.readRepositoryFile!(path);
    const moved = delta.analysis.movedPackages ?? {};
    const direct = delta.analysis.changedDependencies ?? [];
    const requested = new Set([...profile.packageJson.dependencies, ...profile.packageJson.devDependencies,
      ...Object.values(delta.analysis.dependencyImporters ?? {}).flat(), ...direct]);
    const pnpm = delta.analysis.dependencyLockfile === "pnpm-lock.yaml";
    const hoisted = pnpm && pnpmHoistsPublicly(`${read(".npmrc") ?? ""}\n${read("pnpm-workspace.yaml") ?? ""}`);
    const executables: Record<string, readonly string[] | null> = {};
    for (const name of new Set([...direct, ...delta.analysis.workspaceTrees?.moved ?? [], ...Object.keys(moved)])) {
      if (traced.has(name)) continue;
      let bins = moved[name]?.bins ?? null;
      // pnpm links only a requested package's executables into node_modules/.bin, unless it hoists publicly.
      if (!bins && pnpm && moved[name] && !requested.has(name) && !hoisted) bins = [];
      const versions = moved[name]?.versions;
      if (!bins && !moved[name]?.replaced && (pnpm || versions?.length === 1)) {
        // The lockfile does not name them. An installed manifest does, at exactly a version it resolves, but
        // only for that version: one the change replaced may have had an executable a test still runs.
        const expected = pnpm ? pnpmInstalledManifests(read("pnpm-lock.yaml"), name)
          : versions?.map((version) => ({ path: `node_modules/${name}/package.json`, name, version }));
        const installed = [...new Set(expected?.map((entry) => entry.path))].map((path) => {
          try {
            const manifest = JSON.parse(read(path) ?? "") as { name?: unknown; version?: unknown; bin?: unknown };
            return expected!.some((entry) => entry.path === path && entry.name === manifest.name && entry.version === manifest.version) ? binNames(String(manifest.name), manifest.bin) : undefined;
          } catch { return undefined; }
        });
        if (installed.length > 0 && installed.every((names) => names !== undefined)) bins = [...new Set(installed.flat() as string[])];
      }
      executables[name] = bins;
    }
    // Commands no moved package provides: unmoved dependencies, and the repository's own scripts and executables.
    const known = new Set([...requested].filter((name) => !Object.hasOwn(executables, name)));
    for (const [bin, owner] of Object.entries(EXECUTABLE_OWNERS)) if (known.has(owner)) known.add(bin);
    for (const script of [...Object.keys(profile.packageJson.scripts), ...manifests.flatMap((manifest) => Object.keys(manifest.scripts))]) known.add(script);
    for (const path of this.sortedRepositoryFiles) {
      if (posix.basename(path) !== "package.json") continue;
      try {
        const manifest = JSON.parse(read(path) ?? "") as { name?: unknown; bin?: unknown } | null;
        if (typeof manifest?.name === "string") for (const bin of binNames(manifest.name, manifest.bin)) if (!Object.values(executables).some((bins) => bins?.includes(bin))) known.add(bin);
      } catch { /* not a manifest */ }
    }
    const matcher = packageUseMatcher(executables, known);
    if (matcher.names.size === 0) return;
    for (const [kind, bodies] of [["the test script", scripts.test], ["a workspace package script", scripts.workspace]] as const) {
      for (const body of bodies) {
        const use = commandUse(body, matcher);
        if (use) return fail(`${changedFile} changed and a script uses an affected package (${kind} ${use}); full validation required`);
      }
    }
    // A config names a package it registers as a plain string (a preset, a plugin). Direct dependencies were checked by the caller.
    const transitive = [...matcher.names].filter((name) => !direct.includes(name));
    const quoted = transitive.length > 0 ? new RegExp(`["'\`](${transitive.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?:/[^"'\`]*)?["'\`]`) : undefined;
    for (const path of this.filesLoadingChange()) {
      const source = isSourceFilePath(path);
      const shell = /\.(?:sh|bash|zsh|ps1|cmd|bat)$/i.test(path);
      const tooling = isImplicitlyLoadedFile(path) && posix.basename(path) !== "package.json" && !path.startsWith(".github/");
      if ((!source && !shell && !tooling) || isLockfile(path) || this.layout.isDocumentationPath(path) || isAgentConfigurationPath(path)) continue;
      const content = read(path);
      if (content === undefined) continue;
      const use = source ? findPackageUse(content, matcher)
        : shell ? content.split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).map((line) => commandUse(line, matcher)).find(Boolean) : undefined;
      const registers = tooling && quoted && compilerConfigNames(path, content, quoted) ? `names ${quoted.exec(content)?.[1]}` : undefined;
      const how = use ?? registers;
      if (!how) continue;
      const declared = declaredNoTests(path, profile);
      if (declared) {
        evidence.push(makeEvidence("DECLARED_INPUT", changedFile, `${path} ${how} but selects no tests: ${declared.because} (diffci.json selectsNoTests)`, path));
        continue;
      }
      if (tooling) return fail(`${changedFile} changed and a file tooling loads uses an affected package (${path} ${how}); full validation required`);
      evidence.push(makeEvidence("DEPENDENCY", changedFile, `${path} ${how}, which the ${changedFile} change affects`, path));
      if (source && this.isTestFile(path)) {
        this.addAffectedTest(changedFile, path, graph, affectedTests, "DEPENDENCY", evidence);
        if (hasNode(graph, path)) this.processSourceChange(path, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
        continue;
      }
      if (hasNode(graph, path)) this.processSourceChange(path, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
      // Code of a nested npm package counts as changed itself, which is what an edit to it would select.
      if (hasNode(graph, path) && Object.keys(this.nestedNpmPackages).length > 0) continue;
      // Whoever runs or reads the file without importing it is reached by reference; no reader means no test.
      if (!this.resolveByReference(path, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { allowNoReaders: true })) {
        return fail(`${changedFile} changed and what runs a file using an affected package could not be resolved (${path} ${how}); full validation required`);
      }
    }
  }

  /**
   * A changed dependency no repository code imports (2026-11-04). Usually a CLI the repository runs by
   * its executable's name: bumping `@diffci.com/diffci`, run as `diffci`, made all 601 DentalPresence
   * tests run. Such a package reaches the suite only by being run or loaded, so it narrows when
   * package-lock.json records its executables and every file naming the package or one of them
   * resolves: a test is selected, graph code selects its dependent tests, and any other code or
   * directing file must itself resolve by reference. Returns why it cannot narrow: the executables are
   * unknown, the name suggests tooling loads it by convention (types, plugins, presets, test runners),
   * or the test script, a file tooling loads, or a test-feeding workflow step names it.
   */
  private resolveUnimportedPackage(
    name: string,
    changedFile: string,
    closureBodies: readonly string[],
    graph: DependencyGraph,
    profile: RepositoryProfile,
    affectedSources: Map<string, ImpactEvidence[]>,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    affectedScripts: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
  ): string | undefined {
    if (/(?:^@types\/|types|plugin|preset|config|loader|register|polyfill|setup|eslint|prettier|stylelint|babel|postcss|tailwind|jest|vitest|mocha|ava|playwright|cypress|typescript|ts-node|^tsx$|swc|esbuild|vite|webpack|rollup)/i.test(name)) {
      return "tooling may load it by naming convention";
    }
    if (this.droppedWithoutBin.has(name)) {
      // No longer requested and never an executable (#504: spotlight dropped @electron/notarize with the only
      // script that required it; electron-builder still installs it, and is attributed on its own). Repository
      // code can no longer reach it, so a file that still names it decides.
      const named = new RegExp(`(?:^|[\\s"'\`=/(])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s"'\`/@),;:])`, "m");
      for (const path of this.sortedRepositoryFiles) {
        if (isLockfile(path) || this.layout.isDocumentationPath(path) || isAgentConfigurationPath(path)) continue;
        if (named.test(this.readRepositoryFile!(path) ?? "")) return `it is no longer requested, and ${path} still names it`;
      }
      evidence.push(makeEvidence("DEPENDENCY", changedFile, `${name} is no longer requested, had no executable, and no file names it, so no repository code can load it`));
      return undefined;
    }
    let bins: string[];
    if (this.repositoryFiles?.has("package-lock.json")) {
      let bin: unknown;
      try {
        const lock = JSON.parse(this.readRepositoryFile!("package-lock.json") ?? "") as { packages?: Record<string, { bin?: unknown }> };
        bin = lock.packages?.[`node_modules/${name}`]?.bin;
      } catch { return "package-lock.json could not be parsed"; }
      bins = binNames(name, bin);
    } else {
      // pnpm-lock.yaml says only whether a package has executables, not their names (#504). After
      // `pnpm install` each requesting importer's node_modules links the resolved package, whose own
      // manifest names them; it counts only while it holds exactly the version the lockfile resolves.
      const installed = this.repositoryFiles?.has("pnpm-lock.yaml") ? pnpmInstalledManifests(this.readRepositoryFile!("pnpm-lock.yaml"), name) : undefined;
      if (!installed) return "its executables are unknown without package-lock.json";
      const names = new Set<string>();
      for (const expected of installed) {
        let manifest: { name?: unknown; version?: unknown; bin?: unknown } | undefined;
        try { manifest = JSON.parse(this.readRepositoryFile!(expected.path) ?? ""); } catch { manifest = undefined; }
        if (!manifest || manifest.name !== expected.name || manifest.version !== expected.version) {
          return `its executables are unknown: ${expected.path} is not installed at ${expected.name}@${expected.version}`;
        }
        for (const bin of binNames(expected.name, manifest.bin)) names.add(bin);
      }
      bins = [...names].sort();
      evidence.push(makeEvidence("DEPENDENCY", changedFile, `${name}'s executables, from its installed manifest: ${bins.length > 0 ? bins.join(", ") : "none"}`));
    }
    if (bins.length === 0) return "it has no executable, so only tooling can load it";
    const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const named = new RegExp(`(?:^|[\\s"'\`=/(])(?:${[name, ...bins].map(escape).join("|")})(?=$|[\\s"'\`/@),;:])`, "m");
    if (closureBodies.some((body) => named.test(body))) return "the test script runs it";
    const scripts = profile.packageJson.scripts;
    for (const path of this.sortedRepositoryFiles) {
      if (path === "package.json" || isLockfile(path) || this.layout.isDocumentationPath(path) || isAgentConfigurationPath(path)) continue;
      const content = this.readRepositoryFile!(path);
      if (content === undefined || !compilerConfigNames(path, content, named)) continue;
      // DiffCI's own config and workflows, for the package providing the `diffci` executable. DiffCI
      // either only observes there or runs the repository's own test command, so its version changes
      // which tests are selected, never their results (2026-11-07: DentalPresence's diffci.config.json
      // and diffci-verify.yml kept the 0.3.34 bump at all 624 tests). A local action may do anything, so
      // it is still checked below.
      if (bins.includes("diffci") && (path === "diffci.config.json" || path.startsWith(".github/workflows/"))) continue;
      // A file the repository declares affects no tests (selectsNoTests) cannot carry the package into
      // them either: DentalPresence's scripts/bump-cli-pins.mjs names @diffci.com/diffci and only its
      // bump workflow runs it, which kept every CLI bump at the full suite (2026-11-30).
      const noTests = declaredNoTests(path, profile);
      if (noTests) {
        evidence.push(makeEvidence("DECLARED_INPUT", changedFile, `${path} names ${name} but selects no tests: ${noTests.because} (diffci.json selectsNoTests)`, path));
        continue;
      }
      if (isImplicitlyLoadedFile(path) || loadsWithoutNaming(path) || posix.basename(path) === "package.json") return `${path} names it and tooling loads that file`;
      if (path.startsWith(".github/")) {
        if (path.startsWith(".github/actions/") || (/^\.github\/workflows\//.test(path) && workflowFeedsTests(content, named, scripts, this.packageScripts))) return `${path} runs it before tests`;
        continue;
      }
      if (isSourceFilePath(path) && this.isTestFile(path)) {
        evidence.push(makeEvidence("DEPENDENCY", changedFile, `${path} names ${name}`, path));
        this.addAffectedTest(changedFile, path, graph, affectedTests, "DEPENDENCY", evidence);
      } else if (isSourceFilePath(path) && hasNode(graph, path)) {
        evidence.push(makeEvidence("DEPENDENCY", changedFile, `${path} names ${name}`, path));
        const testsBefore = affectedTests.size;
        this.processSourceChange(path, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
        // A script no test imports can still be run by a workflow or another command. Reaching no test
        // through the graph does not show that it is not run, so its readers must resolve as for a file
        // outside the graph.
        if (affectedTests.size === testsBefore
          && !this.resolveByReference(path, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { implicitReadersUnresolvable: true })) {
          return `${path} names it, reaches no test through the graph, and its own readers could not be resolved`;
        }
      } else if (isSourceFilePath(path) || DIRECTING_EXTENSIONS.test(path)) {
        if (!this.resolveByReference(path, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { implicitReadersUnresolvable: true })) {
          return `${path} names it and its own readers could not be resolved`;
        }
      }
    }
    return undefined;
  }

  private processChangedPath(
    changedPath: string,
    changedImpact: ChangedImpact,
    graph: DependencyGraph,
    profile: RepositoryProfile,
    affectedSources: Map<string, ImpactEvidence[]>,
    affectedAssets: Map<string, ImpactEvidence[]>,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    affectedScripts: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
    riskSignals: ImpactRiskSignal[],
    fallbackReasons: string[],
  ): void {
    // Declared inputs add their tests to whatever the graph finds. For a covered path they also stand in
    // for the reader evidence whose absence would otherwise fall back below (2026-11-05).
    for (const test of this.declaredTests(changedPath, profile, graph) ?? []) {
      this.addAffectedTest(changedPath, test, graph, affectedTests, "DECLARED_INPUT", evidence);
    }
    const covered = this.declaredCovered.has(changedPath);
    if (profile.denoProject && isDenoGlobalFile(profile.denoProject, changedPath)) {
      // A release that only raises `version` reaches the tests that read the file, unless an import depends
      // on the version (#615).
      if (this.denoVersionOnlyConfigs.has(changedPath) && this.repositoryFiles && this.readRepositoryFile) {
        const use = denoVersionUse(profile.denoProject, changedPath, this.sortedRepositoryFiles, this.readRepositoryFile);
        if (use === undefined) {
          if (hasNode(graph, changedPath)) this.processAssetChange(changedPath, graph, profile, affectedAssets, affectedEntryPoints, affectedTests, affectedSources, evidence);
          if (this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { allowNoReaders: true })) return;
        } else evidence.push(makeEvidence("CONFIG_GLOBAL", changedPath, `Only version changed in ${changedPath}, but ${use}`));
      }
      // These decide how every import resolves, what is installed, and which tests run with which permissions.
      const lock = changedPath.endsWith(".lock");
      const message = `Deno ${lock ? "lockfile" : "configuration"} changed: ${changedPath}; full validation required`;
      evidence.push(makeEvidence(lock ? "LOCKFILE_GLOBAL" : "CONFIG_GLOBAL", changedPath, message));
      riskSignals.push({ level: "critical", reason: lock ? "LOCKFILE_GLOBAL" : "CONFIG_GLOBAL", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    // #350: a Vitest config edit that only swaps built-in reporters or raises `testTimeout` does not change
    // which tests are collected. Vitest loads the file implicitly, so reader resolution cannot bound it;
    // the content check in git-diff.ts is what proves it neutral.
    if (this.selectionNeutral.has(changedPath)) return;
    // An `exports` remap reaches the importers of each subpath it changed, which depend on the subpath's
    // target at HEAD or at the base. A target gone at HEAD is a changed file of this delta or was never
    // importable; one present but outside the graph has unknown importers.
    for (const target of this.exportsRemaps.get(changedPath)?.targets ?? []) {
      if (hasNode(graph, target)) {
        evidence.push(makeEvidence("DEPENDENCY_MANIFEST", changedPath, `${changedPath} remaps an export to ${target}`, target));
        this.processSourceChange(target, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
      } else if (this.repositoryFiles?.has(target) ?? true) {
        const message = `${changedPath} remaps an export to ${target}, which is outside the dependency graph; full validation required`;
        riskSignals.push({ level: "critical", reason: "DEPENDENCY_MANIFEST", message, paths: [changedPath] });
        if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      }
    }
    if (this.goModules?.paths.has(changedPath)) {
      evidence.push(makeEvidence("DEPENDENCY_MANIFEST", changedPath, `${changedPath} changes offline-resolved Go module versions`));
      for (const anchor of this.goModules.anchors) {
        this.processSourceChange(anchor, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
        if (this.isTestFile(anchor)) this.addAffectedTest(changedPath, anchor, graph, affectedTests, "DEPENDENCY_MANIFEST", evidence);
      }
      if (this.goEmbedPaths.has(changedPath)) this.processAssetChange(changedPath, graph, profile, affectedAssets, affectedEntryPoints, affectedTests, affectedSources, evidence);
      const pattern = referencePattern(referenceTokens(changedPath, { ancestors: false }));
      const goSources = new Set(profile.goDependencyPaths?.sources ?? []);
      const unknownReader = this.sortedRepositoryFiles.some(path => {
        if (path === "go.mod" || path === "go.sum" || goSources.has(path) || this.layout.isDocumentationPath(path) || isAgentConfigurationPath(path)) return false;
        const text = this.readRepositoryFile?.(path);
        return text !== undefined && contentNamesPath(text, path, changedPath, pattern, false);
      });
      if (unknownReader || !this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { allowNoReaders: true, implicitReadersUnresolvable: true })) {
        const message = `Go module file readers could not be resolved: ${changedPath}; full validation required`;
        riskSignals.push({ level: "critical", reason: "DEPENDENCY_MANIFEST", message, paths: [changedPath] });
        if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      }
      return;
    }
    if (this.cargoLock?.paths.has(changedPath)) {
      if (!this.cargoLock.manifests.length) evidence.push(makeEvidence("DEPENDENCY_MANIFEST", changedPath, `${changedPath} changes no workspace crate's resolved dependencies`));
      for (const manifest of this.cargoLock.manifests) {
        evidence.push(makeEvidence("DEPENDENCY_MANIFEST", changedPath, `${changedPath} changes the resolved dependencies of ${manifest}`, manifest));
        this.processSourceChange(manifest, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
      }
      for (const reader of profile.rustRootFileReaders?.[changedPath] ?? []) {
        evidence.push(makeEvidence("FILE_REFERENCE", changedPath, `${reader} may read ${changedPath}`, reader));
        this.processSourceChange(reader, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
        if (this.isTestFile(reader)) this.addAffectedTest(changedPath, reader, graph, affectedTests, "FILE_REFERENCE", evidence);
      }
      return;
    }
    if (this.rustUnnamedFiles.has(changedPath)) {
      evidence.push(makeEvidence("DEPENDENCY", changedPath, `${changedPath} is outside every Cargo package and no Rust source names it: Cargo never builds or runs it, so it selects no Rust tests`));
      return;
    }
    if (profile.rustAssets?.includes(changedPath)) {
      this.processAssetChange(changedPath, graph, profile, affectedAssets, affectedEntryPoints, affectedTests, affectedSources, evidence);
      return;
    }
    const testOnly = profile.rustSources?.includes(changedPath) ? profile.rustTestOnlyFiles?.[changedPath] : undefined;
    if (testOnly) {
      // Compiled only into these test targets (a #[cfg(test)] module, an integration test's tree): other
      // crates never build it. Crates that read the owner's files as data still see it.
      evidence.push(makeEvidence("DEPENDENCY", changedPath, `${changedPath} is compiled only into ${testOnly.tests.join(", ")}`));
      for (const test of testOnly.tests) this.addAffectedTest(changedPath, test, graph, affectedTests, "DEPENDENCY", evidence);
      // Only the readers' code may behave differently: none of their own files changed, so what reads
      // those is not reached through them.
      for (const reader of testOnly.readers) {
        evidence.push(makeEvidence("DEPENDENCY", changedPath, `${reader} can read ${changedPath} without depending on it`, reader));
        this.processSourceChange(reader, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { reads: false }, changedPath);
      }
      for (const test of testOnly.readerTests ?? []) {
        evidence.push(makeEvidence("DEPENDENCY", changedPath, `the test target ${test} can read ${changedPath}`, test));
        this.addAffectedTest(changedPath, test, graph, affectedTests, "DEPENDENCY", evidence);
      }
      return;
    }
    if (profile.rustSources?.includes(changedPath)) {
      this.processSourceChange(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
      if (this.isTestFile(changedPath)) this.addAffectedTest(changedPath, changedPath, graph, affectedTests, "DIRECT_CHANGE", evidence);
      return;
    }
    if (profile.bloodSources?.includes(changedPath)) {
      this.processSourceChange(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
      if (this.isTestFile(changedPath)) this.addAffectedTest(changedPath, changedPath, graph, affectedTests, "DIRECT_CHANGE", evidence);
      return;
    }
    // A file a Zig module embeds or imports as data (`@embedFile`, a `.zon` import), whatever its suffix.
    if (profile.zigAssets?.includes(changedPath)) {
      this.processAssetChange(changedPath, graph, profile, affectedAssets, affectedEntryPoints, affectedTests, affectedSources, evidence);
      return;
    }
    // A content file an Astro collection loaded is gone from HEAD, so no edge joins it to its readers.
    if (!hasNode(graph, changedPath)) {
      for (const { reader, directory, matcher, componentReason } of this.contentLoads) {
        if (!changedPath.startsWith(directory) || !matcher.test(changedPath.slice(directory.length))) continue;
        evidence.push(makeEvidence("DELETED_FILE_LEGACY_DEPENDENTS", changedPath, `${reader} loaded ${changedPath} as Astro content`, reader));
        this.processSourceChange(reader, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { reads: false }, changedPath);
        if (this.isTestFile(reader)) this.addAffectedTest(changedPath, reader, graph, affectedTests, "DELETED_FILE_LEGACY_DEPENDENTS", evidence);
        if (componentReason && !fallbackReasons.includes(componentReason)) fallbackReasons.push(componentReason);
      }
    }
    // A SvelteKit route file that is gone was loaded by the router with these components, which never named it (#585).
    if (!hasNode(graph, changedPath)) {
      for (const component of routeDependents(changedPath, this.sortedRepositoryFiles)) {
        if (!hasNode(graph, component)) continue;
        evidence.push(makeEvidence("DELETED_FILE_LEGACY_DEPENDENTS", changedPath, `SvelteKit loaded ${changedPath} with ${component}`, component));
        this.processSourceChange(component, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { reads: false }, changedPath);
      }
    }
    // Android packages these files whatever their extension, so a licence text or a deleted layout counts too (#586).
    const androidOwner = androidResourceOwner(changedPath, profile);
    if (androidOwner) {
      this.processAssetChange(androidOwner, graph, profile, affectedAssets, affectedEntryPoints, affectedTests, affectedSources, evidence, changedPath);
      if (this.isTestFile(androidOwner)) this.addAffectedTest(changedPath, androidOwner, graph, affectedTests, "ASSET_DEPENDENCY", evidence);
      // Tests in another language reach the file only by naming it. When its readers can't be settled, the generic
      // rules below decide.
      const jvmOnly = profile.testFilePaths.every((path) => /\.(?:java|kt|groovy)$/.test(path));
      if (jvmOnly || this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { allowNoReaders: true })) return;
    }
    const jvmOwner = removedJvmOwner(changedPath, graph, profile, this.repositoryFiles);
    if (jvmOwner) {
      // Files that name the removed one are still resolved below.
      evidence.push(makeEvidence("DELETED_FILE_LEGACY_DEPENDENTS", changedPath, `${changedPath} was compiled or packaged with ${jvmOwner}`, jvmOwner));
      this.processSourceChange(jvmOwner, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, undefined, changedPath);
      if (this.isTestFile(jvmOwner)) this.addAffectedTest(changedPath, jvmOwner, graph, affectedTests, "DELETED_FILE_LEGACY_DEPENDENTS", evidence);
    } else if (jvmOwner === "" && !this.declaredCovered.has(changedPath)) {
      const message = `Deleted source/asset ${changedPath} not present in HEAD dependency graph; legacy dependents cannot be determined`;
      evidence.push(makeEvidence("DELETED_FILE_UNKNOWABLE_GRAPH", changedPath, message));
      riskSignals.push({ level: "critical", reason: "DELETED_FILE_UNKNOWABLE_GRAPH", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    // Go's embed metadata is ownership evidence regardless of suffix or documentation naming.
    // Traverse it before generic unknown/docs classification can discard the dependency.
    if (this.goEmbedPaths.has(changedPath)) {
      this.processAssetChange(changedPath, graph, profile, affectedAssets, affectedEntryPoints, affectedTests, affectedSources, evidence);
      return;
    }
    // A `testdata/` path whose parent directory is a Go package's is conventionally read by that
    // package's tests. Ownership and cross-references were resolved above, so every path reaching
    // here selects those tests; the loosened cases (no owner package, cross-package readers,
    // discovery-excluded directory names) fell back and never reach this route.
    const goPackageOwner = this.goPackageTestDataOwner.get(changedPath);
    if (goPackageOwner !== undefined) {
      evidence.push(makeEvidence("GO_TESTDATA", changedPath, `${changedPath} is testdata of Go package ${goPackageOwner}`));
      for (const test of this.goPackageTestFilesByOwner.get(goPackageOwner) ?? []) {
        this.addAffectedTest(changedPath, test, graph, affectedTests, "GO_TESTDATA", evidence);
      }
      return;
    }
    // Code and Django assets take the graph route below. Include tests that read them directly
    // or list their parent directory even when the test never imports the app.
    if ((isSourceFilePath(changedPath) || this.pythonAssets.has(changedPath)) && this.readRepositoryFile) {
      const read = this.readRepositoryFile;
      this.walkerTests ??= this.sortedRepositoryFiles.filter((path) => this.isTestFile(path) && listsDirectories(read(path)));
      for (const test of directoryWalkers(changedPath, this.walkerTests, this.readRepositoryFile)) {
        if (test === changedPath) continue;
        evidence.push(makeEvidence("FILE_REFERENCE", changedPath, `${test} lists a directory containing ${changedPath}`, test));
        this.addAffectedTest(changedPath, test, graph, affectedTests, "FILE_REFERENCE", evidence);
      }
      // A test can also read a code file's source as text without importing it (file-references.ts, sourceTextReaders).
      this.textReaderTests ??= this.sortedRepositoryFiles.filter((path) => this.isTestFile(path) && readsFiles(read(path), path));
      for (const test of sourceTextReaders(changedPath, this.textReaderTests, this.readRepositoryFile)) {
        if (test === changedPath) continue;
        evidence.push(makeEvidence("FILE_REFERENCE", changedPath, `${test} reads ${changedPath} as text`, test));
        this.addAffectedTest(changedPath, test, graph, affectedTests, "FILE_REFERENCE", evidence);
      }
    }
    // Django asset ownership is independent of the suffix (e.g. .html, .xml and .json.gz).
    if (this.pythonAssets.has(changedPath)) {
      this.processAssetChange(changedPath, graph, profile, affectedAssets, affectedEntryPoints, affectedTests, affectedSources, evidence);
      // Static JavaScript can also be source. Keep its normal code analysis as well.
      if (!nodeByPath(graph, changedPath)?.isSource) return;
    }
    const category = changedImpact.category;
    // Compose parses these names as project configuration wherever they live. They may have a YAML
    // extension, but must not take the generic asset route and acquire a second unknown-file reason.
    if (category === "config" && isComposeConfigFile(changedPath)) {
      evidence.push(makeEvidence("CONFIG_GLOBAL", changedPath, `Global ${category} change at ${changedPath}`));
      return;
    }
    if (changedPath === this.dependencyLockfile) {
      // Dependency selection does not cover a test that reads the lockfile's bytes. Unlike general
      // data, no reader is acceptable here because the package-manager effect was modeled already.
      if (this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { allowNoReaders: true, implicitReadersUnresolvable: true })) return;
      const message = `Lockfile readers could not be resolved: ${changedPath}; full validation required`;
      riskSignals.push({ level: "critical", reason: "LOCKFILE_GLOBAL", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    // A lockfile below the root decides what the packages of its directory load. Unless the change was
    // modelled (nestedNpmPackages, nestedNpmChange), any test that reaches code there can behave differently.
    // Before 2026-12-29 such a change selected no tests and required nothing.
    const modelled = posix.basename(changedPath) === "package-lock.json" && Object.hasOwn(this.nestedNpmPackages, posix.dirname(changedPath));
    if ((category === "config" || modelled) && changedPath.includes("/") && isLockfile(changedPath) && !changedPath.split("/").includes("node_modules")) {
      const dir = posix.dirname(changedPath);
      const reached = modelled ? undefined : this.testReachedFrom(dir, graph);
      if (reached === undefined && this.exclusivelyDeclared(changedPath, profile, graph, evidence)) return;
      if (reached === undefined && this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { allowNoReaders: true })) return;
      const message = `Nested lockfile changed: ${changedPath}; full validation required`;
      evidence.push(makeEvidence("LOCKFILE_GLOBAL", changedPath, reached === undefined ? message : `${message} (it installs what ${reached} loads)`));
      riskSignals.push({ level: "critical", reason: "LOCKFILE_GLOBAL", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    // A workspace package's manifest edit beyond version and metadata fields (git-diff.ts clears those)
    // changes what the package installs, runs or exports, which reaches every package importing it.
    // Readers that name the file are only the package's own tests, so they cannot bound it (2026-11-03).
    const workspaceManifest = changedPath.endsWith("/package.json") && !changedPath.split("/").includes("node_modules")
      && !this.contentCleared.has(changedPath) && changedImpact.file.changeType !== "added";
    if (workspaceManifest) {
      const message = `Workspace package manifest changed dependencies, scripts or resolution fields: ${changedPath}; full validation required`;
      evidence.push(makeEvidence("UNKNOWN_FILE", changedPath, message));
      riskSignals.push({ level: "critical", reason: "DEPENDENCY_MANIFEST", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    // Resolved per change PATH (a rename's old path resolves independently); an unresolvable side
    // degrades to the unknown-file fallback below rather than being silently dropped.
    if (category === "test-fixture" && this.claimFixture(changedPath, graph, affectedTests, evidence)) return;
    // A component is loaded through imports like a module: the tests that reach it run it (#585). Files that
    // name it are still resolved below.
    const component = READABLE_COMPONENT.test(changedPath) && hasNode(graph, changedPath);
    if (component) this.processAssetChange(changedPath, graph, profile, affectedAssets, affectedEntryPoints, affectedTests, affectedSources, evidence);
    if (category === "unknown" || category === "test-fixture") {
      // A package.json edit limited to dependency requests is covered by dependency selection, like
      // the lockfile above, so finding no reader is not a gap. Tooling that loads a file naming it
      // still is (2026-11-02).
      const specifiersOnly = (changedPath === "package.json" && this.packageJsonSpecifiersOnly) || this.specifiersOnlyManifests.has(changedPath)
        || this.exportsRemaps.get(changedPath)?.dataChanged === false;
      // An edit to `description` and the like changes nothing any tool acts on, so only a reader of the
      // file could notice it, and finding none is not a gap (2026-12-31).
      const options = specifiersOnly ? { allowNoReaders: true, implicitReadersUnresolvable: true }
        : component ? { allowNoReaders: true, targetIsModule: true }
        : this.metadataOnlyManifests.has(changedPath) || this.isChangelogNote(changedPath) ? { allowNoReaders: true } : {};
      // A tool configuration we recognise by name gets a reason that says what it controls, whether or
      // not some file happens to reference it: a reader of `.mocharc.json` cannot prove which tests
      // notice a change to the runner's settings, so this is still a full run (issue #142).
      const subject = toolConfigurationSubject(changedPath);
      if (subject === undefined && this.exclusivelyDeclared(changedPath, profile, graph, evidence)) return;
      if (this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, options)
        && subject === undefined && !isJvmBuildInput(changedPath, profile)) return;
      if (covered) return;
      if (posix.basename(changedPath) === ".gitignore" && !this.testsMayReadGitignore(changedPath)) {
        // Git reads it, no test runner does. The one effect on a test is which imports count as
        // generated output (#411, #442, #448), and those loads are selected by their package's change
        // paths (collectComputedImportTests), which include this file.
        evidence.push(makeEvidence("DEPENDENCY", changedPath, `${changedPath} is read by git, and no test reads it`));
        return;
      }
      const message = toolConfigurationReason(changedPath, subject) ?? `Unknown changed file: ${changedPath}`;
      evidence.push(makeEvidence("UNKNOWN_FILE", changedPath, message));
      riskSignals.push({ level: "critical", reason: "UNKNOWN_FILE", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    if (category === "docs") return;
    // A rename's old path is gone at HEAD like a deleted file (`X.module.css` -> `X.css`).
    const removed = changedImpact.file.changeType === "deleted" || (changedPath === changedImpact.file.oldPath && changedImpact.file.changeType === "renamed");
    if (isAssetFilePath(changedPath) && !hasNode(graph, changedPath) && !removed && !isDocumentationFile(changedPath, this.layout) && !isLockfile(changedPath)) {
      // An asset no module imports can still be read from disk by a test. It used to select nothing
      // and require nothing, which is a silent skip; it now needs reader evidence like any other
      // non-code file (2026-10-21). Assets (`.json`, `.txt`) are classified before fixture ownership is
      // tried, so a fixture no module imports is claimed here (2026-11-05: LobeHub's
      // src/spawn/__fixtures__/copilotAcp/handshake.json beside the spawn tests).
      if (this.claimFixture(changedPath, graph, affectedTests, evidence)) return;
      const subject = toolConfigurationSubject(changedPath);
      if (subject === undefined && this.exclusivelyDeclared(changedPath, profile, graph, evidence)) return;
      if (this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence,
        { allowNoReaders: isAppPublicLlmDocument(changedPath) })
        && subject === undefined && !isJvmBuildInput(changedPath, profile)) return;
      if (covered || this.setupScopedPaths.has(changedPath)) return;
      if (subject === undefined && this.isNamedWorkerConfig(changedPath)) {
        // Wrangler discovers only `wrangler.toml|json|jsonc`; a differently named config is loaded only
        // when a command or test names it, and the readers above found no test that does (#477).
        evidence.push(makeEvidence("DEPENDENCY", changedPath, `${changedPath} is a Wrangler config that Wrangler loads only when named, and no test names it`));
        return;
      }
      // `.mocharc.json` is an asset by extension; it is still a runner configuration, so it keeps the
      // reason that says so (issue #142).
      const message = toolConfigurationReason(changedPath, subject) ?? `Unknown changed file: ${changedPath}`;
      evidence.push(makeEvidence("UNKNOWN_FILE", changedPath, message));
      riskSignals.push({ level: "critical", reason: "UNKNOWN_FILE", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    if (isAssetFilePath(changedPath)) {
      if (removed && !hasNode(graph, changedPath)) {
        if (this.resolveRemovedFile(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence)) return;
        if (covered) return;
        const message = `Deleted source/asset ${changedPath} not present in HEAD dependency graph; legacy dependents cannot be determined`;
        evidence.push(makeEvidence("DELETED_FILE_UNKNOWABLE_GRAPH", changedPath, message));
        riskSignals.push({ level: "critical", reason: "DELETED_FILE_UNKNOWABLE_GRAPH", message, paths: [changedPath] });
        if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
        return;
      }
      this.processAssetChange(changedPath, graph, profile, affectedAssets, affectedEntryPoints, affectedTests, affectedSources, evidence);
      return;
    }
    if (category === "infrastructure" && isWorkerConfig(changedPath) && this.workerConfigsOutsideSuite()) {
      if (this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence)) return;
      if (covered) return;
      // Wrangler discovers only `wrangler.toml|json|jsonc` on its own. A config with another name
      // (`defaultWrangler.jsonc`) is loaded only when a command names it, and none that a test runs
      // does (the readers above were resolved), so the edit changes no test result (#477).
      if (this.isNamedWorkerConfig(changedPath)) {
        evidence.push(makeEvidence("DEPENDENCY", changedPath, `${changedPath} is a Wrangler config that Wrangler loads only when named, and no test names it`));
        return;
      }
      const message = `Unknown changed file: ${changedPath}`;
      evidence.push(makeEvidence("UNKNOWN_FILE", changedPath, message));
      riskSignals.push({ level: "critical", reason: "UNKNOWN_FILE", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    if (category === "config" || category === "workflow" || category === "infrastructure" || category === "database") {
      evidence.push(makeEvidence("CONFIG_GLOBAL", changedPath, `Global ${category} change at ${changedPath}`));
      return;
    }
    if (infrastructureRole(changedPath) === "code" && !hasNode(graph, changedPath) && !removed) {
      // Code under ops/ is classified like code anywhere else only while the graph can see it. Outside
      // the graph, a test can still reach it only by naming it - one dogfood repository's tests read the Worker
      // entry point `ops/cloudflare/src/index.js` as text (2026-10-28: 7 of 42 replayed fallbacks) - so
      // its readers are resolved like any other non-code file. A deployment definition that names it
      // (wrangler.*, Dockerfile) runs it without naming anything a test would, so that stays global.
      if (this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { implicitReadersUnresolvable: true })) return;
      if (covered) return;
      const message = `Infrastructure code ${changedPath} is outside the dependency graph; full validation required`;
      evidence.push(makeEvidence("INFRASTRUCTURE_GLOBAL", changedPath, message));
      riskSignals.push({ level: "critical", reason: "INFRASTRUCTURE_GLOBAL", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    if (category === "test") {
      this.processTestChange(changedPath, changedImpact, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, riskSignals, fallbackReasons);
      return;
    }
    // A rename's old path too: an unchanged importer of the old name fails at HEAD, and nothing else in the
    // change says so. Only the deletion was checked, so the rename selected nothing (2026-12-31).
    if (removed && !hasNode(graph, changedPath)) {
      if (this.resolveRemovedFile(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence)) return;
      if (covered) return;
      const message = `Deleted source/asset ${changedPath} not present in HEAD dependency graph; legacy dependents cannot be determined`;
      evidence.push(makeEvidence("DELETED_FILE_UNKNOWABLE_GRAPH", changedPath, message));
      riskSignals.push({ level: "critical", reason: "DELETED_FILE_UNKNOWABLE_GRAPH", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }
    // A Python file is also run by name: a JavaScript test or script that calls `python scripts/x.py`
    // names it without importing it. Those readers are added to what the Python graph selects (2026-11-06).
    if (changedPath.endsWith(".py") && profile.pythonSources?.includes(changedPath)) {
      this.resolveByReference(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { allowNoReaders: true });
    }
    this.coverTestScriptPrograms(changedPath, graph, profile, evidence, riskSignals, fallbackReasons);
    this.processSourceChange(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
    this.failToolLoadedOrphan(changedPath, changedImpact, graph, affectedTests, evidence, riskSignals, fallbackReasons, covered || this.setupScopedPaths.has(changedPath));
  }

  /**
   * Code a tool loads by its name rather than through an import (2026-11-17). `.c8rc.js`, `ava.config.js`,
   * `karma.conf.js` and `.mocharc.js` decide how a suite runs, but no file imports them, so the graph
   * reached no test and the plan was SELECTIVE with nothing selected and no reason. CONFIG_PATTERNS names
   * the common ones; this catches the rest: a JavaScript or TypeScript file with a configuration-style
   * name anywhere, or any one at the repository root, that no file imports and that reached no test.
   * An unused module elsewhere (`src/unused.ts`) still selects nothing: no tool loads it by name.
   */
  /**
   * A program the root test script runs itself (`node scripts/check.mjs && node --test`) is part of the
   * suite although no test imports it: the graph saw only an entry point, so a change to it, or to code it
   * imports, selected nothing for it and `verify` passed while `npm test` failed (2026-11-18). Callers
   * that run test-script phases run the phase; everyone else gets the full suite.
   */
  private coverTestScriptPrograms(
    changedPath: string,
    graph: DependencyGraph,
    profile: RepositoryProfile,
    evidence: ImpactEvidence[],
    riskSignals: ImpactRiskSignal[],
    fallbackReasons: string[],
  ): void {
    if (!JS_TS_CODE.test(changedPath) || this.isTestFile(changedPath)) return;
    const programs = testScriptPrograms(profile.packageJson.scripts);
    if (programs.size === 0) return;
    const reached = [changedPath, ...(hasNode(graph, changedPath) ? graph.transitiveDependentsOf(changedPath) : [])];
    for (const path of reached) {
      const program = programs.get(path);
      if (!program || this.isTestFile(path)) continue;
      if (this.selectTestPhases && program.direct) {
        for (const phase of program.phases) {
          this.testPhases.add(phase);
          evidence.push(makeEvidence("FILE_REFERENCE", changedPath, `the test script runs \`${phase}\`, which ${path === changedPath ? "is" : "imports"} ${changedPath}`));
        }
        continue;
      }
      const message = path === changedPath ? `The test script runs ${path}; full validation required` : `The test script runs ${path}, which imports ${changedPath}; full validation required`;
      evidence.push(makeEvidence("CONFIG_GLOBAL", changedPath, message));
      riskSignals.push({ level: "critical", reason: "CONFIG_GLOBAL", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
    }
  }

  private failToolLoadedOrphan(
    changedPath: string,
    changedImpact: ChangedImpact,
    graph: DependencyGraph,
    affectedTests: Map<string, TestImpact>,
    evidence: ImpactEvidence[],
    riskSignals: ImpactRiskSignal[],
    fallbackReasons: string[],
    covered: boolean,
  ): void {
    if (covered || changedImpact.file.changeType === "deleted" || this.isTestFile(changedPath)) return;
    if (!JS_TS_CODE.test(changedPath) || changedPath.split("/").includes("node_modules")) return;
    if (changedPath.includes("/") && !TOOL_LOADED_NAME.test(posix.basename(changedPath))) return;
    if (hasNode(graph, changedPath) && graph.transitiveDependentsOf(changedPath).length > 0) return;
    if ([...affectedTests.values()].some((test) => test.evidence.some((item) => item.changedFile === changedPath))) return;
    // Another rule already explained this path (a runner setup file, issue #139).
    if (fallbackReasons.some((reason) => reason.includes(changedPath))) return;
    const message = toolConfigurationReason(changedPath)
      ?? `Code that no file imports changed: ${changedPath}; a tool may load it by name, so full validation required`;
    evidence.push(makeEvidence("CONFIG_GLOBAL", changedPath, message));
    riskSignals.push({ level: "critical", reason: "CONFIG_GLOBAL", message, paths: [changedPath] });
    fallbackReasons.push(message);
  }

  /** Selects the tests that own `path` as a test fixture (src/repo/test-fixture-ownership.ts), if any do. */
  private claimFixture(path: string, graph: DependencyGraph, affectedTests: Map<string, TestImpact>, evidence: ImpactEvidence[]): boolean {
    const ownership = resolveTestFixtureOwners(path, this.isTestFile, this.repositoryFiles);
    if (!ownership) return false;
    for (const owner of ownership.owners) this.addAffectedTest(path, owner, graph, affectedTests, "TEST_FIXTURE_OWNER", evidence);
    evidence.push(makeEvidence("TEST_FIXTURE_OWNER", path, `Test fixture ${path} under ${ownership.fixtureDir} is owned by ${ownership.owners.length} test(s) in ${ownership.testsDir} (${ownership.scope})`));
    return true;
  }

  /**
   * A file gone at HEAD that the HEAD graph has no node for (2026-11-04). Its old importers cannot be
   * listed, but each one is either changed in this delta (its import was edited or removed, so it is
   * analysed as a changed file), still imports the missing path (an unresolved import), or now resolves
   * the same specifier to a sibling (`./x` from a deleted `x.ts` to a surviving `x/index.ts`). The last
   * two are found here; anything else observes the absence only by naming the file, which the reference
   * resolver checks without its directories. A directory listing is not modelled, as for an added asset
   * the graph does import, nor is a tsconfig `paths` fallback that now resolves to another directory. Previously every such file fell back: the LobeHub catch replay's StyleX
   * migration renames `X.module.css` to `X.css` and 16 of 47 verify commits ran the full suite for it.
   */
  private resolveRemovedFile(
    removedPath: string,
    graph: DependencyGraph,
    profile: RepositoryProfile,
    affectedSources: Map<string, ImpactEvidence[]>,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    affectedScripts: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
    { byName = true }: { byName?: boolean } = {},
  ): boolean {
    if (this.repositoryFiles?.has(removedPath)) return false;
    const key = moduleKey(removedPath);
    const names = new Set([posix.basename(removedPath), posix.basename(removedPath.replace(/\.[^./]+$/, "")), posix.basename(key)]);
    // A removed platform file that was its module's only file (`size.native.js` for `./size`) leaves every
    // import of the plain name unresolved, exactly as deleting a lone `size.js` does, and nothing selected
    // those importers (#597). While a platform sibling survives (`only/index.web.js`) the loop below selects
    // that file's readers instead, which is narrower than the full suite the name would ask for.
    const platformFile = this.platformFile ??= platformFilePattern(this.repositoryFiles ?? [], (path) => this.readRepositoryFile?.(path));
    const platformKey = platformModuleKey(removedPath, platformFile);
    const sibling = this.repositoryFiles
      ? [...this.repositoryFiles].some((file) => file !== removedPath && isSourceFilePath(file) && platformModuleKey(file, platformFile) === platformKey)
      : false;
    if (!sibling) names.add(posix.basename(platformKey));
    // Conservative: any unresolved import whose last segment could name the file blocks, wherever it is.
    const importer = this.unresolved.find((ref) => !ref.computed && names.has(posix.basename(ref.specifier.split(/[?#]/)[0]!)));
    if (importer) {
      const blocker = `${importer.importer} imports ${importer.specifier}, which may have resolved to the removed ${removedPath}`;
      evidence.push(makeEvidence("UNKNOWN_FILE", removedPath, blocker));
      this.referenceBlockers.set(removedPath, [blocker]);
      return false;
    }
    if (byName && !this.resolveByReference(removedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { implicitReadersUnresolvable: true, removed: true })) return false;
    // A removed platform file's module survives in its other platform files, which is what the runner now
    // loads, so their readers are the tests that loaded the removed one (#597).
    for (const node of graph.nodes) {
      if (node.path === removedPath || (moduleKey(node.path) !== key && platformModuleKey(node.path, platformFile) !== platformKey)) continue;
      evidence.push(makeEvidence("DELETED_FILE_LEGACY_DEPENDENTS", removedPath, `${node.path} may now resolve imports of the removed ${removedPath}`, node.path));
      this.processSourceChange(node.path, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
    }
    evidence.push(makeEvidence("DELETED_FILE_LEGACY_DEPENDENTS", removedPath, `No HEAD import can still reach the removed ${removedPath}; its former importers are changed files`));
    return true;
  }

  /** Projects some test compiles (src/repo/compiled-projects.ts), computed once per analysis and only
   * when file contents are available. */
  private compiledProjectsFor(graph: DependencyGraph): CompiledProject[] {
    if (this.compiledProjectCache) return this.compiledProjectCache;
    this.compiledProjectCache = !this.repositoryFiles || !this.readRepositoryFile ? [] : compiledProjects({
      files: this.sortedRepositoryFiles,
      read: this.readRepositoryFile,
      isTestFile: this.isTestFile,
      importsOf: (path) => (hasNode(graph, path) ? graph.dependenciesOf(path) : []),
    });
    return this.compiledProjectCache;
  }

  /** The files the repository's test script runs, when that can be modelled completely. Only plain
   * JavaScript/TypeScript profiles are modelled: workspaces, Vue scopes and Go/Maven adapters own
   * their own universes. */
  private fullSuiteUniverse(profile: RepositoryProfile, graph: DependencyGraph): ScriptUniverse | undefined {
    if (!this.repositoryFiles || !this.readRepositoryFile) return undefined;
    const owned = (record: Record<string, string> | undefined) => Object.keys(record ?? {}).length > 0;
    if (profile.workspaceTestPackages?.length || profile.vueScope || owned(profile.goTestPackages) || owned(profile.mavenTestModules) || owned(profile.gradleTestProjects)) return undefined;
    if (typeof profile.packageJson.scripts.test !== "string") return undefined;
    const files = this.repositoryFiles;
    return modelTestScriptUniverse({
      scripts: profile.packageJson.scripts,
      discoveredTests: profile.testFilePaths,
      dependenciesOf: (path) => (hasNode(graph, path) ? graph.transitiveDependenciesOf(path) : []),
      read: this.readRepositoryFile,
      exists: (path) => files.has(path) || [...files].some((file) => file.startsWith(`${path.replace(/\/$/, "")}/`)),
    });
  }

  /**
   * Narrows an otherwise-unknown changed file to the tests that read it, when every reader resolves
   * (src/repo/file-references.ts). Returns false, leaving the caller's full-validation fallback in
   * place, when the inputs are unavailable, the file is loaded implicitly by tooling, or any reader
   * cannot be resolved.
   */
  /**
   * A Worker config Wrangler cannot find by itself (not `wrangler.toml|json|jsonc`) that some file names,
   * typically a `--config` argument. Reaching a test needs one of those names, and the readers that are
   * tests were resolved already. A custom-named config nothing names stays unknown: how it is loaded is
   * not visible (#378, #477).
   */
  private isNamedWorkerConfig(path: string): boolean {
    if (!isWorkerConfig(path) || /^wrangler\.(?:toml|jsonc?)$/i.test(posix.basename(path))) return false;
    const read = this.readRepositoryFile;
    if (!read) return false;
    const name = posix.basename(path);
    // Every line naming it must run a Wrangler command that serves or ships a Worker (`wrangler dev --config X`,
    // `wrangler deploy --dry-run --config X`): none of those runs a test. `wrangler test`, a test runner or
    // an unrecognised tool naming it could, so such a line keeps the config unknown (a workspace
    // `unit` script, #378).
    const serves = /wrangler[^\w-]+(?:dev|deploy|publish|versions\s+upload|types)\b/i;
    const runsTests = /\b(?:test|vitest|miniflare|unstable_dev|startWorker|getPlatformProxy)\b/i;
    let named = false;
    for (const file of this.sortedRepositoryFiles) {
      if (file === path || isLockfile(file)) continue;
      const content = read(file);
      if (content === undefined || !content.includes(name)) continue;
      let units: string[] = content.split(/\r?\n/);
      if (posix.basename(file) === "package.json") {
        // One script is one command line, however the manifest is formatted.
        try {
          const scripts = (JSON.parse(content) as { scripts?: Record<string, unknown> }).scripts;
          units = Object.values(scripts ?? {}).filter((value): value is string => typeof value === "string");
          if (content.includes(name) && !units.some((unit) => unit.includes(name))) return false;
        } catch { /* unparsable: judge it line by line */ }
      }
      for (const line of units) {
        if (!line.includes(name)) continue;
        if (!serves.test(line) || runsTests.test(line)) return false;
        named = true;
      }
    }
    return named;
  }

  /** Whether any test file could read the `.gitignore` at `path`, so an edit could change what a test sees. */
  private testsMayReadGitignore(path: string): boolean {
    const read = this.readRepositoryFile;
    if (!read) return true;
    return this.sortedRepositoryFiles.some((file) => this.isTestFile(file) && mayReadGitignore(file, read(file) ?? "", path));
  }

  /** Whether Go code a test can run may read any file of the repository without naming it. */
  private goMayListRepository(): boolean {
    const read = this.readRepositoryFile;
    if (!read || this.sortedRepositoryFiles.length === 0) return true;
    return this.goListsRepository ??= goFilesTestsMayRun(this.sortedRepositoryFiles, read)
      .some((path) => { const content = read(path); return content === undefined || mayListGoRepository(path, content); });
  }

  /** A deleted note has no content to check; its name and folder decide. */
  private isChangelogNote(path: string): boolean {
    return CHANGELOG_NOTE.test(path) && !this.readRepositoryFile?.(path)?.startsWith("#!");
  }

  private resolveByReference(
    changedPath: string,
    graph: DependencyGraph,
    profile: RepositoryProfile,
    affectedSources: Map<string, ImpactEvidence[]>,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    affectedScripts: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
    { implicitReadersUnresolvable = false, allowNoReaders = false, removed = false, targetIsModule = false }: { implicitReadersUnresolvable?: boolean; allowNoReaders?: boolean; removed?: boolean; targetIsModule?: boolean } = {},
  ): boolean {
    if (!this.repositoryFiles || !this.readRepositoryFile) return false;
    if (isImplicitlyLoadedFile(changedPath) && !(isWorkerConfig(changedPath) && this.workerConfigsOutsideSuite())) return false;
    // Searching who reads a file costs a pass over every repository file per reader followed. Once the full
    // suite is already required, no answer changes the plan (2026-11-15: verify on diffci.com spent 15
    // minutes resolving ~1,000 changed files after the first fallback reason had decided the run). The
    // search is skipped and the file adds no reason of its own, since "could not be resolved" would be
    // untrue; the full suite covers it. Only the affected tests verify runs ahead of the full suite lose
    // the readers it would have added.
    if (this.fallbackSoFar.length > 0) {
      this.readersNotSearched.add(changedPath);
      return true;
    }
    const layout = this.layout;
    const scripts = profile.packageJson.scripts;
    // A .py file the Python adapter modelled is code like a .js file: pytest runs a test that reads the
    // changed file without anything naming the test, so it must not be followed as a script.
    const pythonSources = new Set([...(profile.pythonSources ?? []), ...(profile.zigSources ?? []), ...(profile.bloodSources ?? [])]);
    const resolution = resolveFileReferences(changedPath, {
      files: this.sortedRepositoryFiles,
      read: this.readRepositoryFile,
      readLarge: this.readLargeFile,
      isTestFile: this.isTestFile,
      isDocumentation: (path) => layout.isDocumentationPath(path) || isAgentConfigurationPath(path),
      inGraph: (path) => hasNode(graph, path),
      // A component in the graph is followed to the tests that reach it, like the code it holds (#585).
      isCodeFile: (path) => isSourceFilePath(path) || pythonSources.has(path) || (path !== changedPath && /\.(?:svelte|astro)$/.test(path) && hasNode(graph, path)),
      workflowFeedsTests: (content, names) => workflowFeedsTests(content, names, scripts, this.packageScripts),
      contentCleared: this.contentCleared,
      implicitReadersUnresolvable,
      allowNoReaders,
      removed,
      targetIsModule,
      testPhases: this.selectTestPhases,
      workerConfigsOutsideSuite: this.workerConfigsOutsideSuite(),
    });
    if (resolution.unresolvable.length > 0) {
      const blockers = resolution.blockers.map(({ reason, chain }) => chain.length > 1 ? `${reason} (via ${chain.slice(1).join(" <- ")})` : reason);
      this.referenceBlockers.set(changedPath, blockers);
      evidence.push(makeEvidence("UNKNOWN_FILE", changedPath, `References to ${changedPath} could not be resolved: ${blockers.slice(0, 5).join("; ")}${blockers.length > 5 ? `; and ${blockers.length - 5} more` : ""}`));
      return false;
    }
    for (const reader of resolution.readers) {
      if (reader.kind !== "test" && reader.kind !== "graph-code") continue;
      evidence.push(makeEvidence("FILE_REFERENCE", changedPath, `${reader.path} names ${reader.via}`, reader.path));
    }
    for (const test of resolution.tests) this.addAffectedTest(changedPath, test, graph, affectedTests, "FILE_REFERENCE", evidence);
    for (const phase of resolution.phases) {
      this.testPhases.add(phase);
      evidence.push(makeEvidence("FILE_REFERENCE", changedPath, `the test script runs \`${phase}\`, which reads ${changedPath}`));
    }
    for (const code of resolution.code) {
      if (!affectedSources.has(code)) affectedSources.set(code, []);
      affectedSources.get(code)!.push(makeEvidence("FILE_REFERENCE", changedPath, `${code} reads ${changedPath}`, code));
      // A Next route can read an asset directly from disk (for example, a public llms.txt served by a
      // dynamic route). It has no graph dependent to carry the entry-point relationship, so record the
      // reader itself before following its dependents. Route-visit selection can then retain the specs
      // that exercise that route.
      if (isEntryPoint(profile, code) || classifyNextEntryPoint(code, this.layout)) {
        this.addAffectedEntryPoint(code, profile, affectedEntryPoints, "FILE_REFERENCE", changedPath, evidence);
      }
      const codeDependents = graph.transitiveDependentsOf(code);
      const testDependents = this.testDependents(graph, code, codeDependents);
      for (const dependent of codeDependents) {
        if (this.isTestFile(dependent) && testDependents.has(dependent)) this.addAffectedTest(changedPath, dependent, graph, affectedTests, "FILE_REFERENCE", evidence);
        else if (nodeByPath(graph, dependent)?.isEntryPoint) this.addAffectedEntryPoint(dependent, profile, affectedEntryPoints, "FILE_REFERENCE", changedPath, evidence);
      }
      for (const scriptPath of collectScriptsAmong([code, ...codeDependents], this.isTestFile, this.layout)) {
        if (!affectedScripts.has(scriptPath)) affectedScripts.set(scriptPath, []);
        affectedScripts.get(scriptPath)!.push(makeEvidence("FILE_REFERENCE", changedPath, `${changedPath} is read by script ${scriptPath}`, scriptPath));
      }
    }
    return true;
  }

  private processAssetChange(
    assetPath: string,
    graph: DependencyGraph,
    profile: RepositoryProfile,
    affectedAssets: Map<string, ImpactEvidence[]>,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    affectedSources: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
    /** The file that changed, when `assetPath` only stands for it in the graph. */
    changedFile: string = assetPath,
  ): void {
    if (!affectedAssets.has(changedFile)) affectedAssets.set(changedFile, []);
    affectedAssets.get(changedFile)!.push(makeEvidence("ASSET_DEPENDENCY", changedFile, `Changed asset: ${changedFile}`));
    if (!hasNode(graph, assetPath)) return;
    const dependents = graph.transitiveDependentsOf(assetPath);
    const testDependents = this.testDependents(graph, assetPath, dependents);
    for (const dependent of dependents) {
      const node = nodeByPath(graph, dependent);
      if (node?.isEntryPoint) {
        this.addAffectedEntryPoint(dependent, profile, affectedEntryPoints, "ASSET_DEPENDENCY", changedFile, evidence);
      }
      if (this.isTestFile(dependent) && testDependents.has(dependent)) {
        this.addAffectedTest(changedFile, dependent, graph, affectedTests, "ASSET_DEPENDENCY", evidence);
      }
      if ((isSourceFilePath(dependent) || (node?.isSource && dependent.endsWith(".py"))) && !this.isTestFile(dependent)) {
        if (!affectedSources.has(dependent)) affectedSources.set(dependent, []);
        affectedSources.get(dependent)!.push(makeEvidence("ASSET_DEPENDENCY", changedFile, `Asset ${changedFile} affects source ${dependent}`, dependent));
      }
    }
  }

  private processSourceChange(
    sourcePath: string,
    graph: DependencyGraph,
    profile: RepositoryProfile,
    affectedSources: Map<string, ImpactEvidence[]>,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    affectedScripts: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
    options?: DependentsOptions,
    /** The file that actually changed, when `sourcePath` is a reader that only stands for it (a crate
     * manifest that can read the change): selection reasons then name the change, not the reader. */
    changedFile: string = sourcePath,
  ): void {
    for (const project of this.compiledProjectsFor(graph)) {
      if (!project.files.has(sourcePath)) continue;
      for (const test of project.tests) {
        this.addAffectedTest(sourcePath, test, graph, affectedTests, "COMPILED_PROJECT", evidence);
        evidence.push(makeEvidence("COMPILED_PROJECT", sourcePath, `${test} compiles ${project.config}, which includes ${sourcePath}`, test));
      }
    }
    if (!hasNode(graph, sourcePath)) {
      if (isPotentialNextEntryPoint(sourcePath, this.layout) || isScriptFile(sourcePath, this.layout)) {
        this.addAffectedEntryPoint(sourcePath, profile, affectedEntryPoints, "NEW_ENTRY_POINT", sourcePath, evidence);
      }
      return;
    }

    if (!this.isTestFile(sourcePath)) {
      if (!affectedSources.has(sourcePath)) affectedSources.set(sourcePath, []);
      affectedSources.get(sourcePath)!.push(makeEvidence("DIRECT_CHANGE", sourcePath, `Changed source: ${sourcePath}`));
    }
    if (isEntryPoint(profile, sourcePath) || classifyNextEntryPoint(sourcePath, this.layout)) {
      this.addAffectedEntryPoint(sourcePath, profile, affectedEntryPoints, "NEXT_ENTRY_POINT", sourcePath, evidence);
    }

    const dependents = graph.transitiveDependentsOf(sourcePath, options);
    const testDependents = this.registryLevelTests(sourcePath, this.exportLevelTests(sourcePath, this.testDependents(graph, sourcePath, dependents, options), evidence), graph, profile, evidence);
    for (const dependent of dependents) {
      if (!this.isTestFile(dependent)) {
        if (!affectedSources.has(dependent)) affectedSources.set(dependent, []);
        affectedSources.get(dependent)!.push(makeEvidence("DEPENDENCY", sourcePath, `${sourcePath} affects ${dependent} via dependency graph`, dependent));
      }
      if (nodeByPath(graph, dependent)?.isEntryPoint) {
        this.addAffectedEntryPoint(dependent, profile, affectedEntryPoints, "DEPENDENCY", sourcePath, evidence);
      }
      if (this.isTestFile(dependent) && testDependents.has(dependent)) {
        this.addAffectedTest(changedFile, dependent, graph, affectedTests, "DEPENDENCY", evidence);
      }
    }

    const reachable = new Set([sourcePath, ...dependents]);
    for (const scriptPath of collectScriptsAmong(reachable, this.isTestFile, this.layout)) {
      if (!affectedScripts.has(scriptPath)) affectedScripts.set(scriptPath, []);
      affectedScripts.get(scriptPath)!.push(makeEvidence("DEPENDENCY", sourcePath, `${sourcePath} affects script ${scriptPath}`, scriptPath));
    }
  }

  /**
   * Handles a directly-changed test file (2026-08-24 fix). Previously changed tests fell through to
   * processSourceChange, which never added the test itself to affectedTests, so a "test-only" diff
   * (e.g. Nx #36723) authorized SAFE_TO_PROPOSE with zero selected tests. Now:
   *   - deleted test: never select the (nonexistent) path; fall back when its node is absent, else
   *     traverse its legacy dependents conservatively;
   *   - rename/copy source identity (oldPath): record the legacy identity only — the destination is the
   *     executable test and is handled on its own path iteration;
   *   - added / modified / renamed-destination / copied-destination: select the test itself and then
   *     traverse dependents (shared test helpers) exactly like processSourceChange.
   */
  private processTestChange(
    changedPath: string,
    changedImpact: ChangedImpact,
    graph: DependencyGraph,
    profile: RepositoryProfile,
    affectedSources: Map<string, ImpactEvidence[]>,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    affectedScripts: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
    riskSignals: ImpactRiskSignal[],
    fallbackReasons: string[],
  ): void {
    const file = changedImpact.file;
    const isOldPath = file.oldPath !== undefined && changedPath === file.oldPath;

    if (file.changeType === "deleted") {
      // Never select a deleted test. If its node is still present (stale/base graph), traverse legacy
      // dependents conservatively; otherwise safety cannot be established and we require full validation.
      if (hasNode(graph, changedPath)) {
        this.processSourceChange(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
        return;
      }
      const message = `Deleted test ${changedPath}; legacy coverage/dependents cannot be established safely`;
      evidence.push(makeEvidence("DELETED_FILE_UNKNOWABLE_GRAPH", changedPath, message));
      riskSignals.push({ level: "critical", reason: "DELETED_FILE_UNKNOWABLE_GRAPH", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }

    if (isOldPath) {
      evidence.push(makeEvidence("RENAMED_FILE_LEGACY_IDENTITY", changedPath, `Renamed test source ${changedPath}; destination handled separately`));
      // A test helper is imported like any module, so its old name can still have importers (2026-12-31).
      // Files that only name it are not searched: a renamed test is usually named by nothing that runs.
      if (file.changeType !== "renamed" || hasNode(graph, changedPath) || !this.repositoryFiles || this.repositoryFiles.has(changedPath)) return;
      if (this.resolveRemovedFile(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence, { byName: false })) return;
      const message = `Deleted source/asset ${changedPath} not present in HEAD dependency graph; legacy dependents cannot be determined`;
      evidence.push(makeEvidence("DELETED_FILE_UNKNOWABLE_GRAPH", changedPath, message));
      riskSignals.push({ level: "critical", reason: "DELETED_FILE_UNKNOWABLE_GRAPH", message, paths: [changedPath] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
      return;
    }

    if (this.isTestFile(changedPath)) {
      this.addAffectedTest(changedPath, changedPath, graph, affectedTests, "DIRECT_TEST_CHANGE", evidence);
    }
    this.processSourceChange(changedPath, graph, profile, affectedSources, affectedEntryPoints, affectedTests, affectedScripts, evidence);
  }

  private addAffectedEntryPoint(
    path: string,
    profile: RepositoryProfile,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    reason: ImpactReason,
    changedFile: string,
    evidence: ImpactEvidence[],
  ): void {
    const ep = isEntryPoint(profile, path);
    const kind = ep?.kind ?? classifyNextEntryPoint(path, this.layout) ?? "unknown";
    const existing = affectedEntryPoints.get(path);
    if (existing) {
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
    } else {
      affectedEntryPoints.set(path, { path, kind, reasons: [reason] });
    }
    evidence.push(makeEvidence(reason, changedFile, `Affected entry point ${path} (${kind})`, path));
  }

  private addAffectedTest(
    changedFile: string,
    testPath: string,
    graph: DependencyGraph,
    affectedTests: Map<string, TestImpact>,
    reason: ImpactReason,
    evidence: ImpactEvidence[],
  ): void {
    let existing = affectedTests.get(testPath);
    if (!existing) {
      existing = { path: testPath, reasons: [], evidence: [] };
      affectedTests.set(testPath, existing);
    }
    if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
    const path = shortestDependentPathToTest(graph, changedFile, testPath);
    const ev = makeEvidence(reason, changedFile, `Affected test: ${testPath} due to ${reason}`, testPath, path);
    existing.evidence.push(ev);
    evidence.push(ev);
  }


  private handleStructuralNextLayout(
    changedImpacts: ChangedImpact[],
    profile: RepositoryProfile,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedSources: Map<string, ImpactEvidence[]>,
    evidence: ImpactEvidence[],
  ): void {
    for (const changedImpact of changedImpacts) {
      if (changedImpact.category !== "entry-point") continue;
      for (const path of allChangePaths(changedImpact.file)) {
        if (!isNextLayoutEntry(this.layout, path)) continue;
        const descendants = collectDescendantEntryPoints(profile, this.layout, path);
        for (const desc of descendants) {
          this.addAffectedEntryPoint(desc.path, profile, affectedEntryPoints, "NEXT_LAYOUT_ANCESTOR", path, evidence);
          if (!affectedSources.has(desc.path)) affectedSources.set(desc.path, []);
          affectedSources.get(desc.path)!.push(makeEvidence("NEXT_LAYOUT_ANCESTOR", path, `Layout ancestor ${path} structurally affects ${desc.path}`, desc.path));
        }
      }
    }
  }

  private handleAddedEntryPoints(
    delta: GitDelta,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedSources: Map<string, ImpactEvidence[]>,
    affectedTests: Map<string, TestImpact>,
    evidence: ImpactEvidence[],
    _fallbackReasons: string[],
  ): void {
    for (const added of this.detectAddedEntryPoints(delta)) {
      if (!affectedEntryPoints.has(added.path)) {
        affectedEntryPoints.set(added.path, { path: added.path, kind: added.kind, reasons: ["NEW_ENTRY_POINT"] });
        evidence.push(makeEvidence("NEW_ENTRY_POINT", added.path, `New entry point: ${added.path} (${added.kind})`, added.path));
      }
      if (added.kind === "test" && !affectedTests.has(added.path)) {
        affectedTests.set(added.path, { path: added.path, reasons: ["NEW_TEST_FILE"], evidence: [makeEvidence("NEW_TEST_FILE", added.path, `New test file: ${added.path}`, added.path)] });
      }
      if (added.kind === "script") {
        if (!affectedSources.has(added.path)) affectedSources.set(added.path, []);
        affectedSources.get(added.path)!.push(makeEvidence("NEW_SCRIPT_FILE", added.path, `New script: ${added.path}`, added.path));
      }
    }
  }

  private detectAddedEntryPoints(delta: GitDelta): Array<{ path: string; kind: NonNullable<EntryPoint["kind"] | "script" | "test"> }> {
    const result: Array<{ path: string; kind: NonNullable<EntryPoint["kind"] | "script" | "test"> }> = [];
    for (const file of delta.files) {
      if (file.changeType !== "added") continue;
      const kind = classifyNextEntryPoint(file.path, this.layout);
      if (kind) result.push({ path: file.path, kind });
      else if (isScriptFile(file.path, this.layout)) result.push({ path: file.path, kind: "script" });
      else if (this.isTestFile(file.path)) result.push({ path: file.path, kind: "test" });
    }
    return result;
  }

  /**
   * Tests can observe a directory through a script they import or run without importing its entries, or by
   * walking it themselves from a computed path (`sources(SRC)` with `const SRC = __dirname`), which names no
   * directory for directoryWalkers to match.
   */
  private collectHelperDirectoryTests(changes: readonly string[], graph: DependencyGraph, profile: RepositoryProfile, affectedTests: Map<string, TestImpact>, evidence: ImpactEvidence[], fullRun: boolean): void {
    const read = this.readRepositoryFile;
    if (!read || !changes.length) return;
    const eligible = changes.filter(path => !this.selectionNeutral.has(path) && !this.exclusivelyDeclared(path, profile, graph)
      && (!declaredNoTests(path, profile) || this.declaredTests(path, profile, graph) !== undefined));
    if (!eligible.length) return;
    const tests = new Set(this.knownTestPaths(profile, graph));
    const pending = [...tests];
    const seen = new Set(pending);
    const forward = this.forwardEdges(graph);
    while (pending.length) {
      const path = pending.pop()!;
      for (const dependency of forward.get(path) ?? []) {
        if (seen.has(dependency)) continue;
        seen.add(dependency);
        pending.push(dependency);
      }
      // A run that is already full needs no more readers.
      if (!JS_TS_CODE.test(path) || (fullRun && tests.has(path))) continue;
      const matched = helperDirectoryChanges(path, read(path), eligible);
      if (!matched.length) continue;
      if (tests.has(path)) {
        if (affectedTests.has(path)) continue;
        for (const change of matched) {
          evidence.push(makeEvidence("FILE_REFERENCE", change, `${path} lists a directory containing ${change}`, path));
          this.addAffectedTest(change, path, graph, affectedTests, "FILE_REFERENCE", evidence);
        }
        continue;
      }
      const dependents = graph.transitiveRuntimeDependentsOf?.(path, { reads: false }) ?? graph.transitiveDependentsOf(path, { reads: false });
      for (const test of dependents) {
        if (!tests.has(test)) continue;
        for (const change of matched) {
          if (test === change) continue;
          evidence.push(makeEvidence("FILE_REFERENCE", change, `${test} runs ${path}, which lists a directory containing ${change}`, path));
          this.addAffectedTest(change, test, graph, affectedTests, "FILE_REFERENCE", evidence);
        }
      }
    }
  }

  /**
   * Tests that list every repository file (DiffCI/core#363 finding 4; file-references.ts, repositoryListing).
   * One that reads the files' contents depends on every file, so any change selects it, documentation
   * included. One that only lists their names sees only additions, deletions, renames and copies.
   */
  private collectRepositoryListingTests(delta: GitDelta, graph: DependencyGraph, affectedTests: Map<string, TestImpact>, evidence: ImpactEvidence[]): void {
    if (!this.readRepositoryFile || delta.files.length === 0) return;
    const read = this.readRepositoryFile;
    this.repositoryListers ??= this.sortedRepositoryFiles.flatMap((test) => {
      if (!this.isTestFile(test)) return [];
      const listing = repositoryListing(read(test), test);
      return listing ? [{ test, listing }] : [];
    });
    if (this.repositoryListers.length === 0) return;
    const structural = delta.files.find((file) => file.changeType === "added" || file.changeType === "deleted" || file.changeType === "renamed" || file.changeType === "copied");
    const anyChange = delta.files[0]!;
    for (const { test, listing } of this.repositoryListers) {
      const cause = listing === "contents" ? anyChange : structural;
      if (!cause) continue;
      const message = listing === "contents"
        ? `${test} lists every repository file and reads their contents; ${cause.path} changed`
        : `${test} lists every repository file; ${cause.path} was ${cause.changeType}`;
      evidence.push(makeEvidence("FILE_REFERENCE", cause.path, message, test));
      this.addAffectedTest(cause.path, test, graph, affectedTests, "FILE_REFERENCE", evidence);
    }
  }

  /**
   * A computed `import(name)` or `require(path)` can load any file, so no graph edge says which changed
   * file it reaches. It can only change what a test observes if that test runs the importer, so every
   * test that does - the importer itself when it is a test, and each test depending on it - is
   * selected whenever anything other than documentation changed. A loader wholly owned by one declared
   * workspace package is skipped for a delta wholly outside that package only when all of its known
   * dependents remain in the package and no changed path can reach it. Root, unowned and cross-package
   * loads retain the repository-wide behavior. An importer outside the dependency graph has no known
   * runners and requires full validation (2026-10-22, narrowing PR #32's global block: one repository's
   * four computed imports had turned every analysis into a full run).
   */
  private collectComputedImportTests(
    graphResult: DependencyGraphResult,
    graph: DependencyGraph,
    changedImpacts: ChangedImpact[],
    affectedTests: Map<string, TestImpact>,
    evidence: ImpactEvidence[],
    riskSignals: ImpactRiskSignal[],
    fallbackReasons: string[],
  ): void {
    // An `.mdx` post counts as documentation, but a loader whose files are unknown may read it (#593).
    if (!changedImpacts.length) return;
    const astroConfigs = [...new Set(graphResult.unresolved.filter((ref) => ref.astroContentGlob).map((ref) => ref.importer))].sort();
    for (const importer of astroConfigs) {
      const message = `Astro content glob in ${importer} could not be resolved statically; full validation required`;
      evidence.push(makeEvidence("COMPUTED_IMPORT", importer, message));
      riskSignals.push({ level: "critical", reason: "COMPUTED_IMPORT", message, paths: [importer] });
      if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
    }
    if (!changedImpacts.some((impact) => impact.category !== "docs")) return;
    // Keep the unresolved records rather than deduping directly to importers: ownership must be present
    // and agree on every record before a cached or partially analysed graph may narrow this selection.
    const computedByImporter = new Map<string, UnresolvedDependency[]>();
    for (const ref of graphResult.unresolved) {
      if (!ref.computed || ref.astroContentGlob) continue;
      const refs = computedByImporter.get(ref.importer);
      if (refs) refs.push(ref);
      else computedByImporter.set(ref.importer, [ref]);
    }
    if (computedByImporter.size === 0) return;
    const changedPaths = changedImpacts.flatMap((impact) => allChangePaths(impact.file));
    const changeDependents = new Map<string, ReadonlySet<string>>();
    const dependentsOfChange = (path: string): ReadonlySet<string> => {
      let dependents = changeDependents.get(path);
      if (!dependents) changeDependents.set(path, dependents = new Set(graph.transitiveDependentsOf(path)));
      return dependents;
    };
    const pythonUnreachable = this.changeOnlyInUnnamedNonPythonFiles(graph, changedImpacts);
    for (const [importer, allRefs] of [...computedByImporter].sort(([left], [right]) => left.localeCompare(right))) {
      let refs = allRefs;
      if (!hasNode(graph, importer)) {
        const message = `Computed module load in ${importer} is outside the dependency graph; full validation required`;
        evidence.push(makeEvidence("COMPUTED_IMPORT", importer, message));
        riskSignals.push({ level: "critical", reason: "COMPUTED_IMPORT", message, paths: [importer] });
        if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
        continue;
      }
      // A JSON-path load can only observe a changed .json file, and `process.env.X || "pkg"` loads a
      // node_modules package unless the environment says otherwise (#482). Neither can be reached by a
      // change to source, so such a loader selects tests only for the references that remain.
      const jsonChanged = changedPaths.some((path) => path.toLowerCase().endsWith(".json"));
      const liveRefs = refs.filter((ref) => !ref.bareDefault && !(ref.jsonOnly && !jsonChanged));
      if (liveRefs.length === 0) {
        evidence.push(makeEvidence("COMPUTED_IMPORT", importer, `${importer} loads only a JSON path or an environment-selected package; no changed file can be its target`));
        continue;
      }
      refs = liveRefs;
      // A Python computed import loads Python modules and the files Python code names (#461). A change
      // that is only JavaScript/TypeScript source, built Sphinx pages or workflow files (#561) no Python
      // file names, and that no graph edge leads from to the importer, cannot be what it loads.
      if (refs.every((ref) => ref.reason === PYTHON_COMPUTED_IMPORT_REASON) && pythonUnreachable()
        && !changedPaths.some((path) => path === importer || dependentsOfChange(path).has(importer))) {
        evidence.push(makeEvidence("COMPUTED_IMPORT", importer, `${importer} loads a computed Python module; the change is only JavaScript/TypeScript source, built Sphinx pages or workflow files that no Python file names, so it cannot be the target`));
        continue;
      }
      const generated = refs.every((ref) => ref.generated);
      const anyGenerated = generated || refs.some((ref) => ref.generated);
      // follow-path-literals describes computed specifiers; a generated file names no path string.
      // A spawned entry point DiffCI cannot name is a program run, not a module specifier: the declaration does not cover it.
      // Nor does it cover a file DiffCI cannot parse, whose imports may be plain ones.
      if (!anyGenerated && graphResult.profile.diffciConfig?.computedImports === "follow-path-literals" && !refs.some((ref) => ref.reason === SPAWNED_ENTRY_REASON || ref.reason === UNPARSED_FILE_REASON)) {
        evidence.push(makeEvidence("COMPUTED_IMPORT", importer, `${importer} loads a computed module specifier; the repository declares (diffci.json computedImports: follow-path-literals) that such loads reach only files named by path strings, which are already dependencies`));
        continue;
      }
      const importerDependents = graph.transitiveDependentsOf(importer);
      const testDependents = this.testDependents(graph, importer, importerDependents);
      const loaders = [importer, ...importerDependents.filter((path) => testDependents.has(path))].filter((path) => this.isTestFile(path));
      const workspaceRoot = refs[0]?.workspaceRoot;
      const reliablyOwned = typeof workspaceRoot === "string" && refs.every((ref) => ref.workspaceRoot === workspaceRoot);
      if (reliablyOwned) {
        // "" is a single-package repository's root package (#481): every path is inside it, so every
        // change selects the importer's tests.
        const inWorkspace = (path: string) => workspaceRoot === "" || path === workspaceRoot || path.startsWith(`${workspaceRoot}/`);
        const changeInWorkspace = changedPaths.some(inWorkspace);
        // An upstream file in another package can reach the loader through ordinary graph edges, so its
        // change still needs the same computed-load selection even though it is outside the package.
        const changeReachesImporter = changedPaths.some((path) => path === importer || dependentsOfChange(path).has(importer));
        // An outside consumer can pass its own runtime path to the loader. Its known presence keeps the
        // loader global rather than assuming the computed target is package-local.
        const outsideDependent = importerDependents.some((path) => !inWorkspace(path));
        if (!changeInWorkspace && !changeReachesImporter && !outsideDependent) continue;
      }
      // A load inside a function runs only in a test that can call the function (export-reach.ts, call-reach.ts):
      // a test that imports other names from the importer's barrel, or loads a module that only mentions the
      // function inside one the test never names, does not. A load at module load time runs for every test that
      // loads the module, so those keep every dependent.
      const runners = this.computedLoadRunners(importer, loaders, refs, graphResult);
      for (const test of runners) this.addAffectedTest(importer, test, graph, affectedTests, "COMPUTED_IMPORT", evidence);
      const skipped = loaders.length - runners.length;
      const what = generated ? `imports a file its package gitignores (${refs[0]!.workspaceRoot || "the repository's single package"}, generated before tests run)`
        : refs.some((ref) => ref.reason === UNPARSED_FILE_REASON) ? "has a syntax error, so what it imports is unknown" : "loads a computed module specifier";
      evidence.push(makeEvidence("COMPUTED_IMPORT", importer, `${importer} ${what}; the ${runners.length} test(s) that run it are selected${skipped ? ` (${skipped} that load it but cannot call it are not)` : ""}`));
    }
  }

  /**
   * An import of a workspace package whose file DiffCI cannot name (two possible entry files, say) has no
   * edge, so a change to that package reached none of the importer's tests, silently. The package is known
   * even when the file is not: when the change, or anything depending on it, lies in the package, every test
   * that runs the importer is selected. An importer reached this way can itself be in a package someone
   * imports the same way, so this repeats until it finds nothing new. Where type-only edges select nothing
   * but type tests, neither does a type-only import.
   */
  private collectUnmappedPackageTests(
    graphResult: DependencyGraphResult,
    graph: DependencyGraph,
    changedImpacts: ChangedImpact[],
    affectedTests: Map<string, TestImpact>,
    evidence: ImpactEvidence[],
  ): void {
    const runtimeOnly = this.runtimeTestSelection && typeof graph.transitiveRuntimeDependentsOf === "function";
    let pending = graphResult.unresolved.filter((ref) => ref.targetRoot !== undefined && !ref.computed && !(runtimeOnly && ref.typeOnly && !this.isTypeTest(ref.importer)));
    if (!pending.length) return;
    const reached = new Set<string>();
    const reach = (path: string) => {
      if (reached.has(path)) return;
      reached.add(path);
      for (const dependent of this.testDependents(graph, path, graph.transitiveDependentsOf(path))) reached.add(dependent);
    };
    for (const impact of changedImpacts) for (const path of allChangePaths(impact.file)) reach(path);
    for (let found = true; found;) {
      found = false;
      // What another package imports is neither a test file nor prose. A module that loads the prose still counts.
      const inReach = [...reached].filter((path) => !this.isTestFile(path) && !/\.(md|adoc|asciidoc)$/i.test(path));
      const waiting: UnresolvedDependency[] = [];
      for (const ref of pending) {
        if (reached.has(ref.importer)) continue;
        if (!inReach.some((path) => path.startsWith(`${ref.targetRoot}/`))) { waiting.push(ref); continue; }
        found = true;
        reach(ref.importer);
        const tests = [ref.importer, ...this.testDependents(graph, ref.importer, graph.transitiveDependentsOf(ref.importer))].filter((path) => this.isTestFile(path));
        for (const test of tests) this.addAffectedTest(ref.importer, test, graph, affectedTests, "COMPUTED_IMPORT", evidence);
        evidence.push(makeEvidence("COMPUTED_IMPORT", ref.importer, `${ref.importer} imports ${ref.specifier}, and DiffCI cannot tell which file of ${ref.targetRoot} that loads; the change reaches that package, so the ${tests.length} test(s) that run the importer are selected`));
      }
      pending = waiting;
    }
  }

  /**
   * #461: true when every changed path (documentation included) is JavaScript/TypeScript source, part of a
   * built Sphinx site or a GitHub workflow (#561), and no Python file at HEAD names any of them (its path or
   * basename as a string). Without the repository's file list or contents nothing can be shown, so the Python
   * computed-import rule is kept. Lazy and memoised: Python sources are read only when a Python computed
   * import meets such a change.
   *
   * Other data stays broad on purpose. A template can be included by another template, and a `.txt` or `.json`
   * read through a computed name, so "no Python file names it" does not show that a loaded module ignores it.
   */
  private changeOnlyInUnnamedNonPythonFiles(graph: DependencyGraph, changedImpacts: ChangedImpact[]): () => boolean {
    let answer: boolean | undefined;
    return () => {
      if (answer !== undefined) return answer;
      const paths = changedImpacts.flatMap((impact) => allChangePaths(impact.file));
      const read = this.readRepositoryFile;
      answer = false;
      if (!read || paths.length === 0) return answer;
      const sitePages: Array<{ path: string; site: string }> = [];
      const others: string[] = [];
      for (const path of paths) {
        const site = PYTHON_IMPORTABLE.test(path) ? undefined : sphinxSiteOf(path, this.repositoryFiles);
        if (site) sitePages.push({ path, site });
        else if (JS_TS_CODE.test(path.toLowerCase()) || WORKFLOW_FILE.test(path)) others.push(path);
        else return answer;
      }
      const candidates = this.repositoryFiles ?? new Set(graph.nodes.map((node) => node.path));
      const pattern = others.length ? referencePattern(others.flatMap((path) => referenceTokens(path, { ancestors: false }))) : undefined;
      const namesSitePage = sitePages.length ? sitePageNamer(sitePages) : undefined;
      for (const path of candidates) {
        if (!PYTHON_SOURCE.test(path)) continue;
        const content = read(path);
        // An unreadable Python file may name the change.
        if (content === undefined || pattern?.test(content) || namesSitePage?.(content)) return answer;
      }
      answer = true;
      return answer;
    };
  }

  /** Playwright specs that visit an affected Next.js route (route-visits.ts, 2026-11-06). Without the
   * repository's contents no spec can be read, which leaves selection as the graph made it. */
  private collectRouteVisitTests(
    profile: RepositoryProfile,
    graph: DependencyGraph,
    affectedEntryPoints: Map<string, EntryPointImpact>,
    affectedTests: Map<string, TestImpact>,
    evidence: ImpactEvidence[],
  ): void {
    const read = this.readRepositoryFile;
    if (!read) return;
    const entries = [...affectedEntryPoints.values()].filter((entry) => entry.kind.startsWith("next-"));
    if (entries.length === 0) return;
    const specs = this.knownTestPaths(profile, graph).flatMap((path) => {
      const source = read(path);
      return source !== undefined && isPlaywrightSpec(source) ? [{ path, visits: visitedRoutes(source) }] : [];
    });
    if (specs.length === 0) return;
    for (const entry of entries) {
      const route = nextAppRoute(entry.path, entry.kind);
      for (const spec of specs) {
        const visited = route ? spec.visits.paths.find((path) => routeMatches(route, path)) : undefined;
        const why = !route ? `${entry.path} has no route DiffCI can derive, so every end-to-end spec may reach it`
          : visited ? `${spec.path} visits ${visited}, served by ${entry.path}`
          : spec.visits.computed ? `${spec.path} visits a URL built at run time, which may be served by ${entry.path}`
          : undefined;
        if (!why) continue;
        this.addAffectedTest(entry.path, spec.path, graph, affectedTests, "ROUTE_VISIT", evidence);
        evidence.push(makeEvidence("ROUTE_VISIT", entry.path, why, spec.path));
      }
    }
  }

  /**
   * A runner configuration that did not change but reads or imports something that did, such as the version in its
   * package's manifest. Which tests run was read from files that did not change, so only how those tests behave can
   * differ: all of them are selected. Before 2027-01-01 a configuration the runner finds by itself selected nothing
   * here, and one split over several files (`inputs`) ran the whole repository: Vercel AI's release commits bump
   * `packages/ai/package.json`, whose version its Vitest configuration passes to the tests. A configuration that
   * names tests outside its package keeps the full run, and so does a split one not read completely or at the root.
   * Returns the `inputs` covered this way, and those no change can alter.
   */
  private collectReadingConfigSuites(profile: RepositoryProfile, graph: DependencyGraph, changed: ReadonlySet<string>, setupFiles: ReadonlyMap<string, unknown>, affectedSources: ReadonlyMap<string, ImpactEvidence[]>, affectedTests: Map<string, TestImpact>, evidence: ImpactEvidence[], fallbackReasons: string[]): Set<string> {
    const loads = this.configurationLoads(graph, setupFiles, affectedSources);
    const covered = new Set<string>();
    const outside = (path: string) => posix.isAbsolute(path) || posix.normalize(path).split("/").includes("..");
    for (const { packageRoot, profile: child } of [{ packageRoot: "", profile }, ...(profile.workspaceTestPackages ?? [])]) {
      const prefix = packageRoot === "" ? "" : `${packageRoot}/`;
      const configs = child.testRunnerConfigs ?? [];
      const marked = (file: string) => affectedSources.has(prefix + file) && !changed.has(prefix + file);
      const reads = (file: string) => marked(file) && loads(prefix + file);
      for (const input of configs.flatMap((config) => config.inputs ?? [])) if (marked(input) && !reads(input)) covered.add(prefix + input);
      const select = (path: string, tests: readonly string[]) => {
        for (const test of tests) this.addAffectedTest(path, test, graph, affectedTests, "SETUP_FILE_SCOPE", evidence);
        evidence.push(makeEvidence("SETUP_FILE_SCOPE", path, `${path} did not change but reads a changed file; the ${tests.length} test(s) it runs are selected`));
      };
      const reached = configs.filter((config) => reads(config.file) || config.inputs?.some(reads));
      if (!reached.length) continue;
      const own = this.knownTestPaths(profile, graph).filter((test) => test.startsWith(prefix));
      for (const config of reached) {
        if (!reads(config.file)) continue;
        if ([...config.includes, ...config.roots].some(outside)) {
          const message = `${prefix + config.file} reads a changed file and runs tests outside its package; full validation required`;
          if (!fallbackReasons.includes(message)) fallbackReasons.push(message);
          continue;
        }
        const exact = config.authoritative && config.includes.length > 0;
        select(prefix + config.file, exact ? own.filter((test) => config.includes.some((glob) => matchesTestGlob(test.slice(prefix.length), glob))) : own);
      }
      if (packageRoot === "" || !own.length) continue;
      for (const input of new Set(configs.flatMap((config) => config.inputs ?? []).filter(reads))) {
        const readers = configs.filter((config) => config.inputs?.includes(input));
        if (readers.some((config) => config.runner !== "vitest" || !config.authoritative || config.discoveryError || config.projects || config.projectDiscoveryErrors?.length || !config.includes.length || [...config.includes, ...config.roots].some(outside))) continue;
        covered.add(prefix + input);
        select(prefix + input, own);
      }
    }
    return covered;
  }

  /**
   * Whether the change that marked a configuration affected can alter what the configuration does. The graph links a
   * file to every path it names, but a configuration does not run the modules it names as aliases or setup files: the
   * tests do, and they are selected through their own imports or the setup rule. Such a target counts only when it
   * changed itself. 2027-01-02 LobeHub replay k113: its Vitest configuration aliases `./src/utils/server`, so a change
   * to anything behind that file selected all 3,643 tests. Evidence that is not from an edge always counts.
   */
  private configurationLoads(graph: DependencyGraph, setupFiles: ReadonlyMap<string, unknown>, affectedSources: ReadonlyMap<string, ImpactEvidence[]>): (config: string) => boolean {
    const read = this.readRepositoryFile;
    if (!read) return () => true;
    let outgoing: Map<string, DependencyEdge[]> | undefined;
    const stem = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "");
    /** What `config` loads, with the targets it only names; undefined when edges cannot show it. */
    const reach = (config: string): Set<string> | undefined => {
      if (!outgoing) {
        outgoing = new Map();
        for (const edge of graph.edges) {
          const edges = outgoing.get(edge.from);
          if (edges) edges.push(edge); else outgoing.set(edge.from, [edge]);
        }
      }
      const named = new Set<string>();
      const loaded = new Set([config]);
      for (const file of loaded) {
        let aliases: Set<string> | undefined;
        for (const { to, kind } of outgoing.get(file) ?? []) {
          // A reader of a directory is reached from any file in it, which no walk from the reader shows.
          if (kind === "reads" || kind === "test-reads") return undefined;
          if (kind === "type-import" && this.runtimeTestSelection) continue;
          if (kind === "path-literal") {
            if (!aliases) {
              const source = read(file);
              const directory = posix.dirname(file);
              aliases = new Set(source === undefined ? [] : aliasOnlyPaths(file, source).map((text) => stem(posix.normalize(posix.join(directory, text)))));
            }
            if (setupFiles.has(to) || aliases.has(stem(to))) { named.add(to); continue; }
          }
          loaded.add(to);
        }
      }
      return new Set([...loaded, ...named]);
    };
    return (config) => {
      const marks = affectedSources.get(config) ?? [];
      if (marks.some(({ reason }) => reason !== "DEPENDENCY" && reason !== "ASSET_DEPENDENCY")) return true;
      const reached = reach(config);
      return !reached || marks.some(({ changedFile }) => reached.has(changedFile) || !hasNode(graph, changedFile));
    };
  }

  /** A config whose setup loads its whole package (`loadsWholePackage`, #610): any change that reaches the package selects all its tests. */
  private collectWholePackageSuites(profile: RepositoryProfile, graph: DependencyGraph, reachedPaths: readonly string[], affectedTests: Map<string, TestImpact>, evidence: ImpactEvidence[]): void {
    for (const { packageRoot, profile: child } of [{ packageRoot: "", profile }, ...(profile.workspaceTestPackages ?? [])]) {
      const prefix = packageRoot === "" ? "" : `${packageRoot}/`;
      for (const config of child.testRunnerConfigs ?? []) {
        if (!config.loadsWholePackage) continue;
        const code = reachedPaths.filter((path) => !this.layout.isDocumentationPath(path));
        const reached = code.find((path) => path.startsWith(prefix)) ?? (code.length && this.unreachedFileLeavesPackage(prefix, graph) ? code[0] : undefined);
        if (reached === undefined) continue;
        const tests = this.knownTestPaths(profile, graph).filter((test) => {
          if (!test.startsWith(prefix)) return false;
          const path = test.slice(prefix.length);
          return config.includes.some((glob) => matchesTestGlob(path, glob)) && !config.excludeGlobs.some((glob) => matchesTestGlob(path, glob));
        });
        for (const test of tests) this.addAffectedTest(reached, test, graph, affectedTests, "SETUP_FILE_SCOPE", evidence);
        if (tests.length) evidence.push(makeEvidence("SETUP_FILE_SCOPE", reached, `The test setup of ${prefix}${config.file} loads every source file in its package; its ${tests.length} test(s) are selected`));
      }
    }
  }

  /**
   * Whether a source file of the package that the graph does not hold, because no test or entry point reaches it,
   * may import something outside the package. A change out there then affects it without the graph showing it.
   */
  private unreachedFileLeavesPackage(prefix: string, graph: DependencyGraph): boolean {
    if (prefix === "") return false;
    let names: ReadonlySet<string> | undefined;
    return this.sortedRepositoryFiles.some((path) => {
      if (!path.startsWith(prefix) || !isSourceFilePath(path) || path.endsWith(".d.ts") || this.isTestFile(path) || hasNode(graph, path)) return false;
      const content = this.readRepositoryFile?.(path);
      if (content === undefined) return true;
      return [...content.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g)].some(([, specifier]) => specifier!.startsWith(".")
        ? !posix.join(posix.dirname(path), specifier!).startsWith(prefix)
        : (names ??= this.workspacePackageNames()).has(specifier!.split("/").slice(0, specifier!.startsWith("@") ? 2 : 1).join("/")));
    });
  }

  private workspacePackageNames(): ReadonlySet<string> {
    const names = new Set<string>();
    for (const path of this.sortedRepositoryFiles) {
      if (!path.endsWith("/package.json")) continue;
      try {
        const name = (JSON.parse(this.readRepositoryFile?.(path) ?? "") as { name?: unknown } | null)?.name;
        if (typeof name === "string") names.add(name);
      } catch { /* an unreadable manifest names no package */ }
    }
    return names;
  }

  private collectAlwaysRunTests(
    profile: RepositoryProfile,
    graph: DependencyGraph,
    affectedTests: Map<string, TestImpact>,
    evidence: ImpactEvidence[],
    graphRuntimeTests: readonly string[],
  ): void {
    const alwaysRunPaths = new Set<string>([...(profile.vueTypeTestPaths ?? []), ...(profile.vueRuntimeAlwaysRunPaths ?? []), ...graphRuntimeTests]);
    for (const check of [...this.alwaysRunChecks, ...alwaysRunChecksFromProfile(profile)]) {
      for (const path of this.knownTestPaths(profile, graph)) {
        if (check.patterns.some((pattern) => pattern.test(path))) { alwaysRunPaths.add(path); continue; }
        if (check.globs?.some((glob) => matchesTestGlob(path, glob))) alwaysRunPaths.add(path);
      }
    }
    for (const testPath of alwaysRunPaths) {
      if (!affectedTests.has(testPath)) affectedTests.set(testPath, { path: testPath, reasons: ["ALWAYS_RUN_POLICY"], evidence: [] });
      const existing = affectedTests.get(testPath)!;
      if (!existing.reasons.includes("ALWAYS_RUN_POLICY")) existing.reasons.push("ALWAYS_RUN_POLICY");
      const ev = makeEvidence("ALWAYS_RUN_POLICY", testPath, `Always-run check policy includes ${testPath}`, testPath);
      existing.evidence.push(ev);
      evidence.push(ev);
    }
  }
}

/*
 * The local `matchesGlob` that stood here was DELETED on 2026-08-30.
 *
 * It was the copy Phase 01 intended to remove when `test-discovery.ts` became the single definition of
 * "does this path match this glob", and it carried two defects the shared one does not:
 *
 *   PERFORMANCE. It translated `**\/?(*.)+(spec|test).[jt]s?(x)` into
 *   `^.([^/]*.)+(spec|test).[jt]s.(x)$` - a nested quantifier over an overlapping inner pattern, which
 *   backtracks catastrophically. Measured on one non-matching path: 0.69 ms at 10 characters, 106 ms at
 *   20, 1.8 s at 24, 30 s at 28, roughly 4x per additional character. Prettier's paths are 30-60
 *   characters, so `prettier/prettier` spent 601 seconds per candidate against a full suite that runs in
 *   214, and a single instrumented candidate was still inside this function after 84 minutes with 100%
 *   of CPU samples in it.
 *
 *   CORRECTNESS. It stripped the leading `**\/` and then anchored with `^`, so
 *   `**\/__tests__\/**\/*.[jt]s?(x)` became `^__tests__\/...$` and matched NEITHER
 *   `src/__tests__/foo.test.js` NOR `__tests__/foo.test.js`.
 *
 * Both came from hand-translating glob syntax into regex by string substitution. There is now one
 * implementation, in test-discovery.ts, imported above as `matchesTestGlob`.
 */
