import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { contribution, type AdapterContext, type AdapterContribution, type RepositoryAdapter } from "./types.js";

interface GoPackage {
  Dir: string;
  ImportPath: string;
  ForTest?: string;
  Name?: string;
  Standard?: boolean;
  Module?: { Path?: string; Version?: string; Main?: boolean; Dir?: string; Replace?: { Dir?: string } };
  Error?: unknown;
  DepsErrors?: unknown[];
  Incomplete?: boolean;
  GoFiles?: string[];
  IgnoredGoFiles?: string[];
  CgoFiles?: string[];
  TestGoFiles?: string[];
  XTestGoFiles?: string[];
  EmbedFiles?: string[];
  TestEmbedFiles?: string[];
  XTestEmbedFiles?: string[];
  Imports?: string[];
  TestImports?: string[];
  XTestImports?: string[];
  SFiles?: string[];
  SysoFiles?: string[];
}

/** go list emits adjacent JSON objects, not a JSON array or JSONL. */
export function parseGoList(output: string): GoPackage[] {
  const packages: GoPackage[] = [];
  let start = -1, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < output.length; i++) {
    const c = output[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === "{") { if (depth++ === 0) start = i; }
    else if (c === "}") {
      if (--depth < 0) throw new Error("Invalid go list output");
      if (depth === 0) {
        const pkg = JSON.parse(output.slice(start, i + 1)) as GoPackage;
        if (typeof pkg.Dir !== "string" || typeof pkg.ImportPath !== "string") throw new Error("Incomplete Go package metadata");
        packages.push(pkg);
      }
    } else if (depth === 0 && !/\s/.test(c)) throw new Error("Unexpected go list output");
  }
  if (depth || quoted || !packages.length) throw new Error("Truncated or empty go list output");
  return packages;
}

function internalPath(root: string, path: string): string | undefined {
  const rel = relative(root, resolve(path)).replace(/\\/g, "/");
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? undefined : rel;
}

/** go ./... excludes these names; edits still require full CI (for example testdata reads). */
export function isGoDiscoveryIgnoredPath(path: string): boolean {
  return path.split("/").some(part => part === "testdata" || part.startsWith("_") || part.startsWith("."));
}

interface GoModuleConfig {
  Module?: { Path: string };
  Require?: Array<{ Path: string }>;
  Replace?: Array<{ Old?: { Path?: string }; New?: { Path?: string; Version?: string } }>;
}

function offlineGoEnvironment(gowork: string): NodeJS.ProcessEnv {
  return { ...process.env, GOTOOLCHAIN: "local", GOPROXY: "off", GOSUMDB: "off", GONOPROXY: "none", GOVCS: "*:off", GOWORK: gowork };
}

function goBuildEnvironment(directory: string, env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  const context = JSON.parse(execFileSync("go", ["env", "-json", "GOOS", "GOARCH", "CGO_ENABLED", "GOFLAGS"], {
    cwd: directory, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024,
    windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"],
  })) as Record<string, string>;
  if (["GOOS", "GOARCH", "CGO_ENABLED", "GOFLAGS"].some(key => typeof context[key] !== "string")) return undefined;
  const flags = context.GOFLAGS.trim();
  // Only one -tags= option with a comma-separated tag list is modelled.
  if (flags && !/^-tags=(?:[\p{L}\p{N}_.]+(?:,[\p{L}\p{N}_.]+)*)?$/u.test(flags)) return undefined;
  return { GOOS: context.GOOS, GOARCH: context.GOARCH, CGO_ENABLED: context.CGO_ENABLED, GOFLAGS: flags };
}

function goList(directory: string, env: NodeJS.ProcessEnv, patterns: string[]): string {
  return execFileSync("go", ["list", "-mod=readonly", "-deps", "-test", "-json", ...patterns], {
    cwd: directory, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
    windowsHide: true, env, stdio: ["ignore", "pipe", "pipe"],
  });
}

interface GoWorkspaceFile {
  Use?: Array<{ DiskPath: string }>;
  Replace?: unknown[];
}

interface GoWorkspaceLayout {
  patterns: string[];
  externalUses?: string[];
}

function runGoEdit(repoPath: string, env: NodeJS.ProcessEnv, args: string[]): string {
  return execFileSync("go", args, {
    cwd: repoPath, env, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024,
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
}

/** A bounded workspace with in-repo modules and no replacements. */
function workspaceLayout(context: AdapterContext, env: NodeJS.ProcessEnv): GoWorkspaceLayout | string {
  const json = <T>(args: string[]): T => JSON.parse(runGoEdit(context.repoPath, env, args)) as T;
  // -json only reads the file; no work/use/sync or manifest-changing operations are run.
  const work = json<GoWorkspaceFile>(["work", "edit", "-json", resolve(context.repoPath, "go.work")]);
  if (work.Replace?.length) return "Go workspace replacements require full validation";
  if (!Array.isArray(work.Use) || !work.Use.length) return "Go workspace has no declared modules; full validation required";
  const physicalRoot = realpathSync.native(context.repoPath);
  const modules: Array<{ directory: string; config: GoModuleConfig }> = [];
  for (const use of work.Use) {
    if (typeof use.DiskPath !== "string") return "Go workspace module metadata is incomplete; full validation required";
    const path = resolve(context.repoPath, use.DiskPath);
    const directory = internalPath(context.repoPath, path);
    if (directory === undefined || internalPath(physicalRoot, realpathSync.native(path)) === undefined) {
      return "Go workspace module lies outside the repository; full validation required";
    }
    if (isGoDiscoveryIgnoredPath(directory) || directory.includes("...") || /[\r\n]/.test(directory)) {
      return "Go workspace module path is not supported by package discovery; full validation required";
    }
    const manifest = directory ? `${directory}/go.mod` : "go.mod";
    if (!context.files.includes(manifest)) return "Go workspace module has no tracked go.mod; full validation required";
    if (internalPath(physicalRoot, realpathSync.native(resolve(context.repoPath, manifest))) === undefined) {
      return "Go workspace module manifest lies outside the repository; full validation required";
    }
    const config = json<GoModuleConfig>(["mod", "edit", "-json", resolve(context.repoPath, manifest)]);
    if (!config.Module?.Path) return "Go workspace module metadata is incomplete; full validation required";
    if (config.Replace?.length) return "Go workspace module replacements require full validation";
    modules.push({ directory, config });
  }
  const directories = new Set(modules.map(module => module.directory));
  const paths = new Set(modules.map(module => module.config.Module!.Path));
  if (directories.size !== modules.length || paths.size !== modules.length) return "Go workspace has duplicate modules; full validation required";
  const undeclared = context.files.filter(file => (file === "go.mod" || file.endsWith("/go.mod")) && !isGoDiscoveryIgnoredPath(file))
    .some(file => !directories.has(file === "go.mod" ? "" : file.slice(0, -"/go.mod".length)));
  if (undeclared) return "Go workspace has undeclared modules; full validation required";
  const patterns = modules.map(module => module.directory ? `./${module.directory}/...` : "./...");
  const external = modules.some(module => module.config.Require?.some(requirement => !paths.has(requirement.Path)));
  return { patterns, ...(external ? { externalUses: work.Use.map(use => use.DiskPath) } : {}) };
}

function readWorkspaceSum(path: string, root: string): Buffer | undefined {
  let physicalPath: string;
  try { physicalPath = realpathSync.native(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (internalPath(root, physicalPath) === undefined) throw new Error("Workspace checksum file lies outside its directory");
  return readFileSync(physicalPath);
}

/** Go can update go.work.sum during go list even with -mod=readonly. Check in a disposable workspace first. */
function listWorkspaceWithExternalRequirements(
  repoPath: string, env: NodeJS.ProcessEnv, uses: string[], list: (workspace: string) => string[],
): string[] | string {
  const directory = mkdtempSync(join(tmpdir(), "diffci-go-workspace-"));
  try {
    const work = join(directory, "go.work");
    const sumFile = `${work}.sum`;
    const originalSum = join(repoPath, "go.work.sum");
    const checksum = readWorkspaceSum(originalSum, realpathSync.native(repoPath));
    if (checksum) writeFileSync(sumFile, checksum);
    writeFileSync(work, readFileSync(join(repoPath, "go.work")));

    // Preserve the workspace directives and redirect member paths back to the checkout.
    const absoluteUses = uses.map(use => resolve(repoPath, use));
    const scratchEnv = { ...env, GOWORK: "off" };
    runGoEdit(repoPath, scratchEnv, [
      "work", "edit", ...uses.map(use => `-dropuse=${use}`), ...absoluteUses.map(use => `-use=${use}`), work,
    ]);
    const redirected = JSON.parse(runGoEdit(repoPath, scratchEnv, ["work", "edit", "-json", work])) as GoWorkspaceFile;
    const expected = new Set(absoluteUses);
    if (redirected.Replace?.length || redirected.Use?.length !== uses.length
      || redirected.Use.some(use => !isAbsolute(use.DiskPath) || !expected.delete(resolve(use.DiskPath)))) {
      return "Go workspace could not be isolated for offline metadata; full validation required";
    }
    const outputs = list(work);
    const updated = readWorkspaceSum(sumFile, realpathSync.native(directory));
    if (checksum ? !updated?.equals(checksum) : updated !== undefined) {
      return "Go workspace checksums are incomplete; full validation required";
    }
    return outputs;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Analyses one `go list` output per declared build tag set (#82) and merges them. `flagSets[i]` is the GOFLAGS
 * value output `i` was listed with ("" or "-tags=a,b"). A file is outside the build context only when no set
 * includes it, and each test file records the sets that compile it, so the planner runs its package once per
 * such set. Module-dependency narrowing (go.mod edits) is kept for a single set only. */
export function analyzeGoTagSets(context: AdapterContext, outputs: string[], flagSets: string[]): AdapterContribution {
  const coveredGoFiles = new Set<string>();
  if (outputs.length === 1) {
    const single = analyzeGoMetadata(context, outputs[0]!, { coveredGoFiles });
    single.goTestTagSets = Object.fromEntries(single.testFiles.map(test => [test, [flagSets[0]!]]));
    return single;
  }
  const result = contribution(goAdapter);
  const tagSets: Record<string, string[]> = {};
  const edges = new Set<string>();
  outputs.forEach((output, index) => {
    const part = analyzeGoMetadata(context, output, { buildContext: false, coveredGoFiles });
    for (const reason of part.blockers) if (!result.blockers.includes(reason)) result.blockers.push(reason);
    for (const blocker of part.subjectBlockers ?? []) {
      const known = (result.subjectBlockers ??= []);
      if (!known.some(item => item.path === blocker.path && item.reason === blocker.reason)) known.push(blocker);
    }
    result.sourcePaths.push(...part.sourcePaths);
    result.assetPaths.push(...part.assetPaths);
    for (const edge of part.edges) {
      const key = `${edge.from}\0${edge.to}\0${edge.kind}`;
      if (!edges.has(key)) { edges.add(key); result.edges.push(edge); }
    }
    for (const test of part.testFiles) {
      (tagSets[test] ??= []).push(flagSets[index]!);
      if (!result.testFiles.includes(test)) result.testFiles.push(test);
    }
    for (const [test, target] of Object.entries(part.testPackages)) {
      if (result.testPackages[test] !== undefined && result.testPackages[test] !== target) result.blockers.push(`Go ${test}: build tag sets disagree on its package; full validation required`);
      result.testPackages[test] = target;
    }
  });
  result.sourcePaths = [...new Set(result.sourcePaths)];
  result.assetPaths = [...new Set(result.assetPaths)];
  addGoBuildContextBlocker(context, result, coveredGoFiles);
  result.goTestTagSets = tagSets;
  return result;
}

function addGoBuildContextBlocker(
  context: AdapterContext, result: AdapterContribution, coveredGoFiles = new Set([...result.sourcePaths, ...result.assetPaths]),
): void {
  const uncovered = context.files.filter(file => file.endsWith(".go") && !coveredGoFiles.has(file) && !isGoDiscoveryIgnoredPath(file));
  if (uncovered.length) result.blockers.push(`Go files outside the active build context require full validation: ${uncovered.slice(0, 20).join(", ")}`);
}

interface GoMetadataOptions {
  buildContext?: boolean;
  coveredGoFiles?: Set<string>;
  independent?: boolean;
}

export function analyzeGoMetadata(context: AdapterContext, output: string, options: GoMetadataOptions = {}): AdapterContribution {
  return analyzeGoPackages(context, parseGoList(output), options);
}

function analyzeGoPackages(context: AdapterContext, all: GoPackage[], options: GoMetadataOptions): AdapterContribution {
  const result = contribution(goAdapter);
  if (all.some((pkg) => pkg.Module?.Replace?.Dir && internalPath(context.repoPath, pkg.Module.Replace.Dir) === undefined)) result.blockers.push("Go local module replacement lies outside the repository");
  if (all.some((pkg) => pkg.Error || pkg.Incomplete || pkg.DepsErrors?.length)) result.blockers.push("Go package metadata contains errors");
  const workspace = context.files.includes("go.work");
  const basePackages = all.filter(pkg => !pkg.ForTest && !pkg.ImportPath.endsWith(".test") && !pkg.Standard);
  const byImport = new Map(basePackages.map(pkg => [pkg.ImportPath, pkg]));
  // Dependencies of an external test can be listed only in their recompiled variant.
  for (const pkg of all) {
    if (!pkg.ForTest || pkg.Standard || !pkg.Module || pkg.Module.Main) continue;
    const importPath = pkg.ImportPath.split(" [", 1)[0]!;
    if (byImport.has(importPath)) continue;
    const base = { ...pkg, ImportPath: importPath, Imports: pkg.Imports?.map(name => name.split(" [", 1)[0]!) };
    byImport.set(importPath, base);
    basePackages.push(base);
  }
  const packages = basePackages.filter(pkg => (!workspace || pkg.Module?.Main)
    && (!options.independent || pkg.Module?.Main || pkg.Module?.Replace?.Dir)
    && internalPath(context.repoPath, pkg.Dir) !== undefined);
  const anchors = new Map<string, string>();
  const members = new Map<string, string[]>();
  const replacementInputs = new Map<string, string[]>();
  for (const pkg of packages) {
    // Associate inactive files with their package conservatively. They are not runnable
    // tests, but edits (including build constraints) must still select that package and
    // its dependents. Unaccounted files remain a global blocker below.
    // A package of a locally replaced module is a dependency of the root build only: its tests belong to
    // that module and cannot run from the root, so they are neither selectable tests nor modelled sources.
    const replaced = Boolean(pkg.Module?.Replace?.Dir);
    const testFiles = replaced ? [] : [...(pkg.TestGoFiles ?? []), ...(pkg.XTestGoFiles ?? [])];
    const activeFiles = [...(pkg.GoFiles ?? []), ...(pkg.CgoFiles ?? []), ...testFiles];
    const files = [...activeFiles, ...(pkg.IgnoredGoFiles ?? [])];
    const paths = files.map((file) => internalPath(context.repoPath, resolve(pkg.Dir, file)));
    if (paths.some((p) => p === undefined)) { result.blockers.push("Go package contains files outside the repository"); continue; }
    const sources = paths as string[];
    if (!sources.length) continue;
    // IgnoredGoFiles retain package edges but cannot cover a file under a declared tag set.
    if (options.coveredGoFiles) {
      for (const source of sources.slice(0, activeFiles.length)) options.coveredGoFiles.add(source);
    }
    anchors.set(pkg.ImportPath, sources[0]);
    members.set(pkg.ImportPath, sources);
    result.sourcePaths.push(...sources);
    if (options.independent && replaced) replacementInputs.set(pkg.ImportPath, [...sources]);
    // cgo, assembly/objects, plugins and go:generate hide inputs of this package only (#78). They are
    // scoped to the package directory (graph.ts): a change that reaches the package, or that the package
    // reaches, still falls back; changes elsewhere stay selective. A package at the repository root has
    // no narrower directory, so its blockers stay global.
    const scopedBlocker = (path: string, reason: string) => {
      result.blockers.push(reason);
      (result.subjectBlockers ??= []).push({ path, reason });
    };
    if (pkg.CgoFiles?.length) scopedBlocker(sources[0], `Go ${pkg.ImportPath}: cgo dependencies require full validation`);
    if (pkg.SFiles?.length || pkg.SysoFiles?.length) scopedBlocker(sources[0], `Go ${pkg.ImportPath}: native assembly/object dependencies require full validation`);
    if ([...(pkg.Imports ?? []), ...(pkg.TestImports ?? []), ...(pkg.XTestImports ?? [])].includes("plugin")) scopedBlocker(sources[0], `Go ${pkg.ImportPath}: runtime plugins require full validation`);
    for (const file of sources) {
      const text = readFileSync(resolve(context.repoPath, file), "utf8");
      // go:linkname can reach into any package (including this repository's), so it stays global.
      if (/^\s*\/\/go:linkname\b/m.test(text)) result.blockers.push(`Go ${file}: linked dependencies require full validation`);
      // go:generate output is committed and listed by go list as ordinary source. Accepted gap: a
      // generator that reads Go files of a package this one neither imports nor is imported by.
      else if (/^\s*\/\/go:generate\b/m.test(text)) scopedBlocker(file, `Go ${file}: generated dependencies require full validation`);
    }
    const dir = internalPath(context.repoPath, pkg.Dir)!;
    for (const test of testFiles) {
      const path = internalPath(context.repoPath, resolve(pkg.Dir, test))!;
      result.testFiles.push(path);
      result.testPackages[path] = dir ? `./${dir}` : ".";
    }
    for (const file of [...(pkg.EmbedFiles ?? []), ...(replaced ? [] : [...(pkg.TestEmbedFiles ?? []), ...(pkg.XTestEmbedFiles ?? [])])]) {
      const asset = internalPath(context.repoPath, resolve(pkg.Dir, file));
      if (asset === undefined) { result.blockers.push("Go embedded file escapes repository"); continue; }
      result.assetPaths.push(asset);
      const inputs = replacementInputs.get(pkg.ImportPath);
      if (inputs) inputs.push(asset);
      else result.edges.push({ from: sources[0], to: asset, kind: "asset" });
    }
  }
  for (const pkg of packages) {
    const anchor = anchors.get(pkg.ImportPath);
    if (!anchor || replacementInputs.has(pkg.ImportPath)) continue;
    // A package is the selection unit: every member shares package-level dependencies.
    for (const file of members.get(pkg.ImportPath) ?? []) {
      if (file !== anchor) result.edges.push({ from: anchor, to: file, kind: "import" }, { from: file, to: anchor, kind: "import" });
    }
    const replaced = Boolean(pkg.Module?.Replace?.Dir);
    const pending = [...(pkg.Imports ?? []), ...(replaced ? [] : [...(pkg.TestImports ?? []), ...(pkg.XTestImports ?? [])])];
    const visited = new Set<string>();
    while (pending.length) {
      const imported = pending.pop()!;
      if (visited.has(imported)) continue;
      visited.add(imported);
      const inputs = replacementInputs.get(imported);
      const target = anchors.get(imported);
      if (inputs) {
        for (const input of inputs) result.edges.push({ from: anchor, to: input, kind: "import" });
      } else if (target) {
        if (target !== anchor) result.edges.push({ from: anchor, to: target, kind: "import" });
        continue;
      }
      // Dependencies reached through a replacement are specific to the importing build.
      // Attach them to that importer so the replaced module's own test graph stays independent.
      if (options.independent) pending.push(...(byImport.get(imported)?.Imports ?? []));
    }
  }
  if (workspace && all.some(pkg => pkg.Module && !pkg.Module.Main && pkg.Imports?.some(imported => anchors.has(imported.split(" [", 1)[0]!)))) {
    result.blockers.push("Go external dependency imports a workspace package; full validation required");
  }
  if (!result.sourcePaths.length) result.blockers.push("Go analysis found no local packages");
  // Ignored files/build tags, generation and testdata can change the runnable universe. With several tag
  // sets the caller checks the union instead (analyzeGoTagSets).
  if (options.buildContext !== false) addGoBuildContextBlocker(context, result, options.coveredGoFiles);
  const main = packages.find(pkg => pkg.Module?.Main && pkg.Module.Dir && internalPath(context.repoPath, pkg.Module.Dir) === "")?.Module;
  if (!options.independent && main?.Path && !result.blockers.length) {
    const byImport = new Map(all.filter(pkg => !pkg.ForTest && !pkg.ImportPath.endsWith(".test")).map(pkg => [pkg.ImportPath, pkg]));
    const versions: Record<string, string> = {};
    const closures: Record<string, string[]> = {};
    let complete = true;
    for (const pkg of packages) {
      const anchor = anchors.get(pkg.ImportPath);
      if (!anchor) { complete = false; continue; }
      const pending = [...(pkg.Imports ?? []), ...(pkg.TestImports ?? []), ...(pkg.XTestImports ?? [])];
      const visited = new Set<string>(), modules = new Set<string>();
      while (pending.length) {
        const imported = pending.pop()!;
        if (visited.has(imported)) continue;
        visited.add(imported);
        const dependency = byImport.get(imported);
        if (!dependency) { complete = false; continue; }
        if (dependency.Standard) continue;
        const module = dependency.Module;
        if (!module?.Path || module.Replace) { complete = false; continue; }
        if (!module.Main) {
          if (!module.Version || (versions[module.Path] && versions[module.Path] !== module.Version)) { complete = false; continue; }
          versions[module.Path] = module.Version;
          modules.add(module.Path);
        }
        pending.push(...(dependency.Imports ?? []));
      }
      closures[anchor] = [...modules].sort();
    }
    if (complete) result.goModuleDependencies = { modulePath: main.Path, versions, packages: closures };
  }
  return result;
}

/** Analyze each module's actual build so only local module instances contribute source ownership. */
function independentModules(context: AdapterContext, nestedRoots: string[]): AdapterContribution {
  const result = contribution(goAdapter);
  const roots = ["", ...nestedRoots.map(root => root.slice(0, -1))].sort((a, b) => b.length - a.length);
  const owner = (path: string) => roots.find(root => !root || path === root || path.startsWith(`${root}/`))!;
  const paths = new Set<string>();
  const modules = new Map<string, { directory: string; physicalDirectory: string; config: GoModuleConfig }>();
  const physicalRoot = realpathSync.native(context.repoPath);
  const tracked = new Set(context.files);
  const env = offlineGoEnvironment("off");
  result.goTestModules = {};
  for (const root of [...roots].sort()) {
    const directory = resolve(context.repoPath, root);
    const manifest = resolve(directory, "go.mod");
    const physicalDirectory = realpathSync.native(directory);
    const physicalManifest = realpathSync.native(manifest);
    if (internalPath(physicalRoot, physicalDirectory) === undefined || internalPath(physicalDirectory, physicalManifest) === undefined) {
      result.blockers.push("Go independent module directory or manifest lies outside the repository; full validation required");
      return result;
    }
    const run = (args: string[]) => execFileSync("go", args, { cwd: directory, env, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const config = JSON.parse(run(["mod", "edit", "-json"])) as GoModuleConfig;
    if (!config.Module?.Path || paths.has(config.Module.Path) || realpathSync.native(run(["-C", ".", "env", "GOMOD"]).trim()) !== physicalManifest) {
      result.blockers.push("Go independent modules require unique module paths and module mode; full validation required");
      return result;
    }
    paths.add(config.Module.Path);
    modules.set(root, { directory, physicalDirectory, config });
  }
  const physicalOwners = [...modules].sort(([, left], [, right]) => right.physicalDirectory.length - left.physicalDirectory.length);
  for (const [root, { directory, config }] of modules) {
    const replacementRoots = new Map<string, Set<string>>();
    for (const { Old, New } of config.Replace ?? []) {
      if (!Old?.Path || !New?.Path || New.Version || isAbsolute(New.Path)) {
        result.blockers.push("Go independent module replacements must use relative local paths; full validation required");
        return result;
      }
      const target = internalPath(context.repoPath, resolve(directory, New.Path));
      const targetModule = target === undefined ? undefined : modules.get(target);
      if (target === undefined || !targetModule || target === root) {
        result.blockers.push("Go independent module replacement must target another discovered module inside the repository; full validation required");
        return result;
      }
      const known = replacementRoots.get(Old.Path) ?? new Set<string>();
      known.add(target);
      replacementRoots.set(Old.Path, known);
    }
    const build = goBuildEnvironment(directory, env);
    if (!build) {
      result.blockers.push(`Go module ${root || "."}: Go custom build flags or incomplete build context require full validation`);
      return result;
    }
    const packages = parseGoList(goList(directory, { ...env, GOFLAGS: build.GOFLAGS }, ["./..."]));
    if (packages.some(pkg => {
      if (pkg.ImportPath.endsWith(".test")) return false;
      const module = pkg.Module;
      const replacement = module?.Replace?.Dir;
      if (!module?.Main && !replacement) return false;
      const packagePath = internalPath(context.repoPath, pkg.Dir);
      if (packagePath === undefined) return true;
      const packageRoot = owner(packagePath);
      if (module.Main) return packageRoot !== root || module.Path !== config.Module?.Path;
      const target = replacement && internalPath(context.repoPath, replacement);
      return target !== packageRoot || !replacementRoots.get(module?.Path ?? "")?.has(packageRoot);
    })) {
      result.blockers.push("Go independent module files have unavailable or ambiguous ownership; full validation required");
      return result;
    }
    const files = context.files.filter(file => owner(file) === root);
    const local = analyzeGoPackages({ ...context, files }, packages, { independent: true });
    result.blockers.push(...local.blockers.map(reason => `Go module ${root || "."}: ${reason}`));
    if (local.blockers.length) return result;
    const acceptedRoots = new Set([root, ...[...replacementRoots.values()].flatMap(roots => [...roots])]);
    if ([...local.sourcePaths, ...local.assetPaths].some(file => {
      const fileRoot = owner(file);
      if (!tracked.has(file) || !acceptedRoots.has(fileRoot)) return true;
      const physicalFile = realpathSync.native(resolve(context.repoPath, file));
      const physicalOwner = physicalOwners.find(([, module]) => internalPath(module.physicalDirectory, physicalFile) !== undefined);
      return physicalOwner?.[0] !== fileRoot;
    }) || local.testFiles.some(file => owner(file) !== root)) {
      result.blockers.push("Go independent module files have unavailable or ambiguous ownership; full validation required");
      return result;
    }
    if (result.executionEnv && JSON.stringify(result.executionEnv) !== JSON.stringify(build)) {
      result.blockers.push("Go independent modules have different build environments; full validation required");
      return result;
    }
    result.executionEnv = build;
    result.sourcePaths.push(...local.sourcePaths);
    result.assetPaths.push(...local.assetPaths);
    result.testFiles.push(...local.testFiles);
    result.edges.push(...local.edges);
    for (const [test, target] of Object.entries(local.testPackages)) {
      result.testPackages[test] = target;
      result.goTestModules[test] = root || ".";
    }
  }
  result.sourcePaths = [...new Set(result.sourcePaths)];
  result.assetPaths = [...new Set(result.assetPaths)];
  result.executionEnv = { ...result.executionEnv, GOWORK: "off", GO111MODULE: "on" };
  return result;
}

export const goAdapter: RepositoryAdapter = {
  id: "go", version: "13", kind: "language",
  detect: ({ files }) => files.some((file) => file === "go.mod" || file === "go.work" || file.endsWith(".go")),
  analyze(context) {
    const failure = contribution(this);
    // With a root module, a go.mod under testdata/, _x/ or .x/ is a fixture: `go list ./...` never
    // enters those directories, so it is not a nested module of the build.
    const rooted = context.files.includes("go.mod");
    const nestedRoots = context.files.filter(f => f.endsWith("/go.mod") && !(rooted && isGoDiscoveryIgnoredPath(f)))
      .map(f => f.slice(0, -"go.mod".length));
    const scoped = context.profile.diffciConfig?.go?.scope === "root-module";
    const workspace = context.files.includes("go.work");
    // No root module and no workspace, and every Go file sits inside a nested module: those modules are
    // tools beside a repository written in another language (Paperclip's tools/agent-shim, 2026-11-11).
    // They are not modelled. A change that reaches one falls back; the rest of the repository is planned
    // as if Go were absent, instead of every change falling back.
    if (!context.files.includes("go.mod") && !context.files.includes("go.work") && nestedRoots.length
      && context.files.filter(file => file.endsWith(".go")).every(file => nestedRoots.some(root => file.startsWith(root)))) {
      const reason = "Go modules without a root go.mod are not modelled; a change that reaches one requires full validation";
      return { ...failure, confinedOnly: true, directoryBlockers: nestedRoots.map(root => ({ directory: root.slice(0, -1), reason })) };
    }
    const tagSets = context.profile.diffciConfig?.go?.tags;
    if (!workspace && rooted && nestedRoots.length && !scoped) {
      if (tagSets) {
        failure.blockers.push("Go build tag sets with independent nested modules require full validation");
        return failure;
      }
      try { return independentModules(context, nestedRoots); }
      catch {
        failure.blockers.push("Go independent module metadata unavailable: every module must resolve offline; full validation required");
        return failure;
      }
    }
    if (!workspace && !rooted) {
      failure.blockers.push("Go support requires one root go.mod or a supported go.work; other module layouts require full validation");
      return failure;
    }
    if (workspace && scoped) {
      failure.blockers.push("Go workspace with root-module scope requires full validation");
      return failure;
    }
    try {
      const workspaceFile = resolve(context.repoPath, "go.work");
      if (workspace && internalPath(realpathSync.native(context.repoPath), realpathSync.native(workspaceFile)) === undefined) {
        failure.blockers.push("Go workspace file lies outside the repository; full validation required");
        return failure;
      }
      const gowork = workspace ? workspaceFile : "off";
      const env = { ...offlineGoEnvironment(gowork), ...(workspace ? { GO111MODULE: "on" } : {}) };
      const buildEnv = goBuildEnvironment(context.repoPath, env);
      if (!buildEnv) {
        failure.blockers.push("Go custom build flags or incomplete build context require full validation");
        return failure;
      }
      const flags = buildEnv.GOFLAGS;
      // Declared tag sets (#82) replace GOFLAGS' single -tags=: two sources for the build context would
      // disagree about what `go test` compiles, so their combination stays conservative.
      if (tagSets && flags) {
        failure.blockers.push("Go build tag sets in diffci.json cannot be combined with GOFLAGS; full validation required");
        return failure;
      }
      const flagSets = tagSets ? tagSets.map(set => set.length ? `-tags=${set.join(",")}` : "") : [flags];
      const layout = workspace ? workspaceLayout(context, { ...env, GOFLAGS: flags }) : { patterns: ["./..."] };
      if (typeof layout === "string") {
        failure.blockers.push(layout);
        return failure;
      }
      // No repository code is executed and module manifests must not be modified.
      const list = (gowork: string) => flagSets.map(goflags => goList(context.repoPath, { ...env, GOFLAGS: goflags, GOWORK: gowork }, layout.patterns));
      const outputs = layout.externalUses ? listWorkspaceWithExternalRequirements(context.repoPath, env, layout.externalUses, list) : list(gowork);
      if (typeof outputs === "string") {
        failure.blockers.push(outputs);
        return failure;
      }
      const excluded = (file: string) => nestedRoots.some(root => file.startsWith(root));
      const scopedContext = scoped ? { ...context, files: context.files.filter(file => !excluded(file)) } : context;
      const result = tagSets ? analyzeGoTagSets(scopedContext, outputs, flagSets) : analyzeGoMetadata(scopedContext, outputs[0]!);
      if (scoped) {
        // A local replacement makes a nested module part of the root module's build. When it points at a
        // nested module root inside the repository, go list already reports the packages the root build
        // uses (with their Dir inside the checkout), so that module is modelled rather than excluded:
        // changes to those packages select their importers, and its other files (its own tests, packages
        // the root does not use, its go.mod) stay outside source metadata and fall back (#81).
        const replaceDirs = new Set(outputs.flatMap(parseGoList).flatMap(pkg => {
          const dir = pkg.Module?.Replace?.Dir;
          if (!dir) return [];
          const internal = internalPath(context.repoPath, dir);
          return [internal === undefined ? dir : `${internal}/`];
        }));
        const replacedRoots = nestedRoots.filter(root => replaceDirs.has(root));
        context.profile.goExcludedModuleRoots = nestedRoots.filter(root => !replacedRoots.includes(root));
        if (replaceDirs.size > replacedRoots.length) result.blockers.push("Go root-module scope with local replacements requires full validation");
      }
      // Commands run from the checkout root. Empty GOWORK overrides inherited settings while
      // allowing Go to discover this checkout's workspace instead of storing an absolute path.
      result.executionEnv = { ...buildEnv,
        ...(workspace ? { GOWORK: "", GO111MODULE: "on" } : {}) };
      return result;
    } catch {
      failure.blockers.push("Go metadata unavailable: install Go and repository dependencies before analysis (go list must succeed offline)");
      return failure;
    }
  },
};
