// SPDX-License-Identifier: MIT
/**
 * Test setup files and runner configurations declared in `angular.json` (issue #592).
 *
 * Angular CLI projects declare test setup inputs in `angular.json` under each project's `test` target
 * (and its `configurations`), rather than in a standalone Vitest or Jest config:
 *   - `@angular/build:unit-test`: `setupFiles`, `providersFile`, `runnerConfig` (and `polyfills`/`styles`/`scripts`)
 *   - `@angular/build:karma` / `@angular-devkit/build-angular:karma`: `polyfills`, `main`, `styles`, `scripts`, `karmaConfig`
 *
 * Local files listed there are never imported by tests, so without reading `angular.json` a change to one
 * produced a SELECTIVE plan with no tests. Each local file is treated as a test setup file scoped to its
 * Angular project (`project.root`), or repository-wide when the project lives at the repository root or
 * widens scope. `runnerConfig` and `karmaConfig` are followed to the configuration files they name.
 * When `angular.json` cannot be read/parsed or a declared local path cannot be resolved, an error is
 * returned so the planner falls back to FULL with a clear reason.
 */
import { posix } from "node:path";
import ts from "typescript";

const CODE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/;
const TS_EXTENSION = /\.[cm]?tsx?$/i;
const ANGULAR_TEST_BUILDERS = new Set([
  "@angular/build:unit-test",
  "@angular/build:karma",
  "@angular-devkit/build-angular:karma",
  "@angular-devkit/build-angular:jest",
]);
const VITEST_AUTO_CONFIGS = [
  "vitest-base.config.ts",
  "vitest-base.config.mts",
  "vitest-base.config.cts",
  "vitest-base.config.js",
  "vitest-base.config.mjs",
  "vitest-base.config.cjs",
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.cts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
];

export interface AngularSetupEntry {
  /** Repo-relative path to the local setup file. */
  readonly path: string;
  /** Human-readable config label, e.g. `angular.json#projects.app`. */
  readonly config: string;
  /** Repo-relative project directory when tests are confined to it; `undefined` for repo root or widened scope. */
  readonly scope: string | undefined;
  /** Optional Sass includePaths from `stylePreprocessorOptions.includePaths` (repo-relative). */
  readonly styleIncludePaths: readonly string[];
}

export interface AngularRunnerConfigRef {
  /** Repo-relative path to the referenced runner or Karma config file. */
  readonly path: string;
  /** Human-readable Angular config label that referenced it. */
  readonly from: string;
  /** Whether this is a Karma config (`karmaConfig` or `runner: "karma"`) vs a Vitest/Jest runner config. */
  readonly kind: "runner" | "karma";
  /** Project scope (`undefined` for repo root / widened). */
  readonly scope: string | undefined;
  /** Resolution base directories for setup paths inside this config. */
  readonly bases: readonly string[];
}

export interface AngularTestSetup {
  readonly entries: readonly AngularSetupEntry[];
  readonly configRefs: readonly AngularRunnerConfigRef[];
  readonly unreadable: readonly string[];
  readonly errors: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalizes a workspace-relative path against `base`; returns `undefined` if absolute, globbed, or escaping the repo. */
function normalizeUnder(base: string, raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\") || /^[A-Za-z]:/.test(trimmed) || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return undefined;
  }
  if (/[*?{}[\]]/.test(trimmed)) return undefined;
  const joined = posix.normalize(posix.join(base || ".", trimmed)).replace(/(?<!\/)\/+$/, "");
  if (joined === ".." || joined.startsWith("../")) return undefined;
  return joined === "." ? "" : joined.replace(/^\.\//, "");
}

/** Resolves a local file path against `workspaceDir` (and `projectDir` when distinct). */
function resolveLocalFile(
  raw: string,
  workspaceDir: string,
  projectDir: string,
  fileSet: ReadonlySet<string>,
  byStem: ReadonlyMap<string, readonly string[]>,
  allowStem: boolean,
): string[] | undefined {
  // In angular.json, a path that escapes workspaceDir cannot legitimately resolve inside projectDir.
  const workspaceCandidate = normalizeUnder(workspaceDir, raw);
  if (workspaceCandidate === undefined) return undefined;
  const candidates = [workspaceCandidate];
  if (projectDir && projectDir !== workspaceDir) {
    const projectCandidate = normalizeUnder(projectDir, raw);
    if (projectCandidate !== undefined && projectCandidate !== workspaceCandidate) candidates.push(projectCandidate);
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (fileSet.has(candidate)) return [candidate];
    if (allowStem) {
      const stemMatches = byStem.get(candidate);
      if (stemMatches?.length) return [...stemMatches];
    }
  }
  return undefined;
}

/** Package name from a bare npm specifier (`@scope/pkg/sub` -> `@scope/pkg`, `zone.js/testing` -> `zone.js`). */
function barePackageName(specifier: string): string | undefined {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes("\\") || /^[A-Za-z]:/.test(specifier)) {
    return undefined;
  }
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) return parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : undefined;
  return parts[0] || undefined;
}

/** Direct subdirectory names under `workspaceDir` present in the repository inventory. */
function workspaceSubdirectories(files: readonly string[], workspaceDir: string): Set<string> {
  const dirs = new Set<string>();
  const prefix = workspaceDir ? `${workspaceDir}/` : "";
  for (const file of files) {
    if (prefix && !file.startsWith(prefix)) continue;
    const rest = prefix ? file.slice(prefix.length) : file;
    const slash = rest.indexOf("/");
    if (slash > 0) dirs.add(rest.slice(0, slash));
  }
  return dirs;
}

/** Dependency names declared in `package.json` at `workspaceDir` (and repository root if nested). */
function declaredDependencies(workspaceDir: string, read: (path: string) => string | undefined): Set<string> {
  const deps = new Set<string>();
  const manifests = workspaceDir ? [`${workspaceDir}/package.json`, "package.json"] : ["package.json"];
  for (const manifest of manifests) {
    const text = read(manifest);
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        const block = parsed[field];
        if (isPlainObject(block)) for (const name of Object.keys(block)) deps.add(name);
      }
    } catch { /* ignore unparseable package.json here; other checks handle it */ }
  }
  return deps;
}

/** Whether an unresolved `polyfills` entry is an external npm package specifier rather than a missing local file. */
function isExternalPolyfill(raw: string, topDirs: ReadonlySet<string>, deps: ReadonlySet<string>): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith(".") || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("..") || /[?*{}[\]]/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith("node_modules/")) return true;
  if (TS_EXTENSION.test(trimmed)) return false;
  const firstSegment = trimmed.split("/")[0]!;
  if (topDirs.has(firstSegment)) return false;
  const pkg = barePackageName(trimmed);
  if (!pkg) return false;
  if (pkg === "zone.js" || pkg.startsWith("@") || deps.has(pkg)) return true;
  // Single-segment `.js`/`.mjs`/`.cjs` file not in package.json (e.g. `missing-polyfill.js`) is treated as a missing local file.
  if (!trimmed.includes("/") && CODE_EXTENSION.test(trimmed)) return false;
  return /^[a-z0-9._-]+(?:\/[a-z0-9._@-]+)*$/i.test(trimmed);
}

/** Whether an unresolved `styles` or `scripts` entry refers to an installed package rather than a missing local file. */
function isExternalAsset(raw: string, topDirs: ReadonlySet<string>, deps: ReadonlySet<string>): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith(".") || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("..") || /[?*{}[\]]/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith("node_modules/")) return true;
  const firstSegment = trimmed.split("/")[0]!;
  if (topDirs.has(firstSegment)) return false;
  const pkg = barePackageName(trimmed);
  if (!pkg) return false;
  return pkg.startsWith("@") || deps.has(pkg);
}

/** Extracts `stylePreprocessorOptions.includePaths` from an Angular option set as normalized repo-relative paths. */
function collectStyleIncludePaths(optionSets: readonly Record<string, unknown>[], workspaceDir: string, projectDir: string): string[] {
  const paths: string[] = [];
  for (const options of optionSets) {
    const styleOpts = options.stylePreprocessorOptions;
    if (!isPlainObject(styleOpts) || !Array.isArray(styleOpts.includePaths)) continue;
    for (const entry of styleOpts.includePaths) {
      if (typeof entry !== "string") continue;
      const fromWorkspace = normalizeUnder(workspaceDir, entry);
      if (fromWorkspace !== undefined && !paths.includes(fromWorkspace)) paths.push(fromWorkspace);
      if (projectDir && projectDir !== workspaceDir) {
        const fromProject = normalizeUnder(projectDir, entry);
        if (fromProject !== undefined && !paths.includes(fromProject)) paths.push(fromProject);
      }
    }
  }
  return paths;
}

/**
 * Reads every `angular.json` in `files`, extracting local test setup files, referenced `runnerConfig` and
 * `karmaConfig` files, and any unreadable configuration or unresolved path errors.
 */
export function angularTestSetup(
  files: readonly string[],
  read: (path: string) => string | undefined,
): AngularTestSetup {
  const angularJsons = files
    .filter((file) => posix.basename(file) === "angular.json" && !file.split("/").includes("node_modules"))
    .sort();
  if (angularJsons.length === 0) {
    return { entries: [], configRefs: [], unreadable: [], errors: [] };
  }

  const fileSet = new Set(files);
  const byStem = new Map<string, string[]>();
  for (const file of files) {
    if (!CODE_EXTENSION.test(file)) continue;
    const stem = file.replace(CODE_EXTENSION, "");
    byStem.set(stem, [...(byStem.get(stem) ?? []), file]);
    if (posix.basename(stem) === "index") {
      const dir = posix.dirname(stem);
      byStem.set(dir, [...(byStem.get(dir) ?? []), file]);
    }
  }

  const entries: AngularSetupEntry[] = [];
  const configRefs: AngularRunnerConfigRef[] = [];
  const unreadable: string[] = [];
  const errors: string[] = [];

  const fail = (angularJson: string, detail: string) => {
    if (!unreadable.includes(angularJson)) unreadable.push(angularJson);
    if (!errors.includes(detail)) errors.push(detail);
  };

  for (const angularJson of angularJsons) {
    const workspaceDir = posix.dirname(angularJson) === "." ? "" : posix.dirname(angularJson);
    const content = read(angularJson);
    if (content === undefined) {
      fail(angularJson, `${angularJson} could not be read`);
      continue;
    }
    if (content.trim() === "") {
      fail(angularJson, `${angularJson} could not be parsed`);
      continue;
    }
    const parsed = ts.parseConfigFileTextToJson(angularJson, content);
    if (parsed.error !== undefined || !isPlainObject(parsed.config)) {
      fail(angularJson, `${angularJson} could not be parsed`);
      continue;
    }

    const projects = parsed.config.projects;
    if (projects === undefined) continue;
    if (!isPlainObject(projects)) {
      fail(angularJson, `${angularJson} has an invalid projects field`);
      continue;
    }

    const topDirs = workspaceSubdirectories(files, workspaceDir);
    const deps = declaredDependencies(workspaceDir, read);

    for (const [projectName, projectValue] of Object.entries(projects)) {
      const configLabel = `${angularJson}#projects.${projectName}`;
      if (!isPlainObject(projectValue)) {
        fail(angularJson, `${configLabel} is not an object`);
        continue;
      }

      let projectDir = workspaceDir;
      if (projectValue.root !== undefined) {
        if (typeof projectValue.root !== "string") {
          fail(angularJson, `${configLabel} has an invalid root`);
          continue;
        }
        const normalizedRoot = projectValue.root.trim() === "" ? workspaceDir : normalizeUnder(workspaceDir, projectValue.root);
        if (normalizedRoot === undefined) {
          fail(angularJson, `${configLabel} root "${projectValue.root}" could not be resolved`);
          continue;
        }
        projectDir = normalizedRoot;
      }

      const targetContainers: Record<string, unknown>[] = [];
      for (const containerKey of ["architect", "targets"] as const) {
        const container = projectValue[containerKey];
        if (container === undefined) continue;
        if (!isPlainObject(container)) {
          fail(angularJson, `${configLabel}.${containerKey} is not an object`);
          continue;
        }
        targetContainers.push(container);
      }

      for (const container of targetContainers) {
        for (const [targetName, targetValue] of Object.entries(container)) {
          if (targetName !== "test") {
            if (!isPlainObject(targetValue)) continue;
            const builder = typeof targetValue.builder === "string" ? targetValue.builder
              : typeof targetValue.executor === "string" ? targetValue.executor : "";
            if (!ANGULAR_TEST_BUILDERS.has(builder)) continue;
          }
          if (!isPlainObject(targetValue)) {
            fail(angularJson, `${configLabel} test target "${targetName}" is not an object`);
            continue;
          }

          const optionSets: Record<string, unknown>[] = [];
          if (targetValue.options !== undefined) {
            if (!isPlainObject(targetValue.options)) {
              fail(angularJson, `${configLabel} test target "${targetName}" options is not an object`);
              continue;
            }
            optionSets.push(targetValue.options);
          }
          if (targetValue.configurations !== undefined) {
            if (!isPlainObject(targetValue.configurations)) {
              fail(angularJson, `${configLabel} test target "${targetName}" configurations is not an object`);
              continue;
            }
            for (const [cfgName, cfgValue] of Object.entries(targetValue.configurations)) {
              if (!isPlainObject(cfgValue)) {
                fail(angularJson, `${configLabel} test configuration "${cfgName}" is not an object`);
                continue;
              }
              optionSets.push(cfgValue);
            }
          }

          // A project at the repository root covers the whole suite (undefined -> FULL). A nested project
          // stays scoped to its directory unless an `include` glob widens outside it.
          let projectScope: string | undefined = projectDir || undefined;
          for (const options of optionSets) {
            if (options.include === undefined) continue;
            if (!Array.isArray(options.include) || options.include.some((glob) => typeof glob !== "string" || glob.startsWith("/") || glob.includes(".."))) {
              projectScope = undefined;
            }
          }

          const builder = typeof targetValue.builder === "string" ? targetValue.builder
            : typeof targetValue.executor === "string" ? targetValue.executor : "";
          const styleIncludePaths = collectStyleIncludePaths(optionSets, workspaceDir, projectDir);
          const bases = [...new Set([workspaceDir, projectDir])];

          const addLocalEntry = (resolvedPaths: readonly string[], withStylePaths: boolean) => {
            for (const path of resolvedPaths) {
              entries.push({
                path,
                config: configLabel,
                scope: projectScope,
                styleIncludePaths: withStylePaths ? styleIncludePaths : [],
              });
            }
          };

          const readSingleLocalFile = (optionName: string, value: unknown) => {
            if (value === undefined) return;
            if (typeof value !== "string" || value.trim() === "") {
              fail(angularJson, `${configLabel} option ${optionName} is not a file path`);
              return;
            }
            if (value.trim().startsWith("node_modules/")) return;
            const resolved = resolveLocalFile(value, workspaceDir, projectDir, fileSet, byStem, true);
            if (!resolved) {
              fail(angularJson, `${configLabel} option ${optionName} names "${value}", which could not be resolved`);
              return;
            }
            addLocalEntry(resolved, false);
          };

          for (const options of optionSets) {
            // 1. setupFiles (array of local setup file paths)
            if (options.setupFiles !== undefined) {
              if (!Array.isArray(options.setupFiles)) {
                fail(angularJson, `${configLabel} option setupFiles is not an array`);
              } else {
                for (const item of options.setupFiles) {
                  if (typeof item !== "string" || item.trim() === "") {
                    fail(angularJson, `${configLabel} option setupFiles contains a non-string entry`);
                    continue;
                  }
                  if (item.trim().startsWith("node_modules/")) continue;
                  const resolved = resolveLocalFile(item, workspaceDir, projectDir, fileSet, byStem, true);
                  if (!resolved) {
                    fail(angularJson, `${configLabel} option setupFiles names "${item}", which could not be resolved`);
                    continue;
                  }
                  addLocalEntry(resolved, false);
                }
              }
            }

            // 2. providersFile (single local TS/JS file)
            readSingleLocalFile("providersFile", options.providersFile);

            // 3. main (single local TS/JS entry file, e.g. src/test.ts)
            readSingleLocalFile("main", options.main);

            // 4. polyfills (string or string[], mixing npm package specifiers like zone.js and local files)
            if (options.polyfills !== undefined) {
              const items = typeof options.polyfills === "string" ? [options.polyfills]
                : Array.isArray(options.polyfills) ? options.polyfills : undefined;
              if (!items) {
                fail(angularJson, `${configLabel} option polyfills is not a string or array`);
              } else {
                for (const item of items) {
                  if (typeof item !== "string" || item.trim() === "") {
                    fail(angularJson, `${configLabel} option polyfills contains a non-string entry`);
                    continue;
                  }
                  const resolved = resolveLocalFile(item, workspaceDir, projectDir, fileSet, byStem, true);
                  if (resolved) {
                    addLocalEntry(resolved, false);
                  } else if (!isExternalPolyfill(item, topDirs, deps)) {
                    fail(angularJson, `${configLabel} option polyfills names "${item}", which could not be resolved`);
                  }
                }
              }
            }

            // 5. styles and scripts (string or { input: string })
            for (const optionName of ["styles", "scripts"] as const) {
              const list = options[optionName];
              if (list === undefined) continue;
              if (!Array.isArray(list)) {
                fail(angularJson, `${configLabel} option ${optionName} is not an array`);
                continue;
              }
              for (const item of list) {
                const raw = typeof item === "string" ? item
                  : isPlainObject(item) && typeof item.input === "string" ? item.input : undefined;
                if (raw === undefined || raw.trim() === "") {
                  fail(angularJson, `${configLabel} option ${optionName} contains an unreadable entry`);
                  continue;
                }
                const resolved = resolveLocalFile(raw, workspaceDir, projectDir, fileSet, byStem, optionName === "scripts");
                if (resolved) {
                  addLocalEntry(resolved, optionName === "styles");
                } else if (!isExternalAsset(raw, topDirs, deps)) {
                  fail(angularJson, `${configLabel} option ${optionName} names "${raw}", which could not be resolved`);
                }
              }
            }

            // 6. runnerConfig (`boolean | string`)
            if (options.runnerConfig !== undefined) {
              const runnerKind: "runner" | "karma" = options.runner === "karma" || builder.endsWith(":karma") ? "karma" : "runner";
              if (typeof options.runnerConfig === "boolean") {
                if (options.runnerConfig) {
                  const searchDirs = [...new Set([projectDir, workspaceDir])];
                  for (const dir of searchDirs) {
                    for (const name of VITEST_AUTO_CONFIGS) {
                      const candidate = dir ? `${dir}/${name}` : name;
                      if (fileSet.has(candidate)) {
                        configRefs.push({ path: candidate, from: configLabel, kind: runnerKind, scope: projectScope, bases });
                      }
                    }
                  }
                }
              } else if (typeof options.runnerConfig === "string" && options.runnerConfig.trim() !== "") {
                const resolved = resolveLocalFile(options.runnerConfig, workspaceDir, projectDir, fileSet, byStem, true);
                if (!resolved) {
                  fail(angularJson, `${configLabel} option runnerConfig names "${options.runnerConfig}", which could not be resolved`);
                } else {
                  for (const path of resolved) {
                    configRefs.push({ path, from: configLabel, kind: runnerKind, scope: projectScope, bases });
                  }
                }
              } else {
                fail(angularJson, `${configLabel} option runnerConfig has an unreadable value`);
              }
            }

            // 7. karmaConfig (`string`)
            if (options.karmaConfig !== undefined) {
              if (typeof options.karmaConfig !== "string" || options.karmaConfig.trim() === "") {
                fail(angularJson, `${configLabel} option karmaConfig is not a file path`);
              } else {
                const resolved = resolveLocalFile(options.karmaConfig, workspaceDir, projectDir, fileSet, byStem, true);
                if (!resolved) {
                  fail(angularJson, `${configLabel} option karmaConfig names "${options.karmaConfig}", which could not be resolved`);
                } else {
                  for (const path of resolved) {
                    configRefs.push({ path, from: configLabel, kind: "karma", scope: projectScope, bases });
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  return { entries, configRefs, unreadable: unreadable.sort(), errors };
}

/** Karma config keys that list files loaded into the Karma test browser. */
const KARMA_SETUP_KEYS = new Set(["files", "customContextFile", "customDebugFile", "customClientContextFile"]);

/** Extracts static literal file paths and `basePath` from a Karma JS/TS configuration file. */
export function karmaConfigFiles(path: string, content: string): { basePath?: string; literals: string[]; unreadable: boolean } {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  let basePath: string | undefined;
  const literals: string[] = [];
  let unreadable = false;

  const extractString = (node: ts.Node): string | undefined => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isCallExpression(node)) {
      const parts = node.arguments
        .filter((arg): arg is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
          ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))
        .map((arg) => arg.text);
      if (parts.length > 1) return parts.join("/");
    }
    return undefined;
  };

  const extractKarmaEntry = (node: ts.Expression): string | undefined => {
    const direct = extractString(node);
    if (direct !== undefined) return direct;
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === "pattern") {
          return extractString(prop.initializer);
        }
      }
    }
    return undefined;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      const key = node.name.text;
      if (key === "basePath") {
        const value = extractString(node.initializer);
        if (value !== undefined) basePath = value;
        else unreadable = true;
      } else if (KARMA_SETUP_KEYS.has(key)) {
        const init = node.initializer;
        if (ts.isArrayLiteralExpression(init)) {
          for (const element of init.elements) {
            if (ts.isSpreadElement(element)) { unreadable = true; continue; }
            const value = extractKarmaEntry(element);
            if (value === undefined) unreadable = true;
            else literals.push(value);
          }
        } else {
          const value = extractKarmaEntry(init);
          if (value === undefined) unreadable = true;
          else literals.push(value);
        }
      }
    } else if (ts.isShorthandPropertyAssignment(node) && KARMA_SETUP_KEYS.has(node.name.text)) {
      unreadable = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { basePath, literals, unreadable };
}
