/**
 * A repository's own DiffCI configuration (Phase 01 follow-up, 2026-08-26).
 *
 * WHY. `DEFAULT_ALWAYS_RUN_CHECKS` in src/repo/impact.ts forced certain test files to be selected
 * regardless of what the dependency graph said, matching on patterns like `test-api-guardrails`,
 * `verify-*.test.` and `scripts/*.test.mjs`. Those are DiffCI's and DentalPresence's own file names,
 * compiled into the engine and applied to every repository it analysed. On an external repository
 * they matched nothing, so the policy was simultaneously a repo-specific default AND dead weight.
 *
 * The policy itself is worth keeping - some tests really must run regardless of reachability, because
 * they check global properties a dependency graph cannot see. What was wrong is WHERE the list lived.
 * A repository is the only thing that can say which of its own tests those are, so it says so, here:
 *
 *     // package.json
 *     { "diffci": { "alwaysRunTests": ["**\/security.test.*", "scripts/**\/*.test.mjs"] } }
 *
 * or in a `diffci.json` at the repository root, with the same shape. Absent configuration means no
 * always-run policy - not a guessed one.
 *
 * Globs, not regular expressions: globs are already the vocabulary a repository uses to describe its
 * tests (vitest `include`, jest `testMatch`), and they go through the same matcher as everything else
 * so one definition of "does this path match" holds throughout.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A declared edge (2026-11-05): when a changed path matches `files`, the tests matching `tests` are
 * selected. For edges static analysis cannot see - fixtures loaded by name, env files, codegen inputs,
 * schemas - the way Nx `namedInputs` and Turborepo `inputs` let a repository say what a task reads.
 */
export interface DeclaredInput {
  files: string[];
  tests: string[];
  /**
   * The declared tests are the only readers of `files` (2026-12-11). Without it, `tests` add to the readers
   * DiffCI finds by name; with it, DiffCI does not look for readers of a matching non-code file at all. For a
   * file whose name is so common that naming it proves nothing: Core's own analyzer code names "package.json"
   * forty times, for the manifests of the repositories it analyses, so a version bump of the CLI's manifest
   * reached 114 tests. Only reader resolution is replaced: a source file still selects its dependents, the
   * dependency, script and configuration rules still apply, and a stale `tests` list never stands in.
   */
  exclusive?: true;
  /** Required with `exclusive`: the plan shows it, as for `selectsNoTests`. */
  because?: string;
}

/**
 * A declared non-input (2026-11-30): a changed path matching `files` selects no tests, for the reason
 * `because` states. For files nothing in the test suite reads, whose only readers DiffCI cannot map to
 * tests (a workflow reading a release pin, say), which would otherwise be "Unknown changed file" and a
 * full run. It covers only that reader gap: source files still select their dependents, and the global
 * rules for workflows, configuration and lockfiles still apply.
 */
export interface DeclaredNoTestInput {
  files: string[];
  because: string;
}

export interface DiffCiRepositoryConfig {
  /** Globs for tests that must be selected on every analysed change, regardless of reachability. */
  alwaysRunTests?: string[];
  /** Edges the repository declares about itself; see DeclaredInput and ImpactAnalyzer.declaredTests. */
  inputs?: DeclaredInput[];
  /** Paths the repository declares affect no tests, each with its reason; see DeclaredNoTestInput. */
  selectsNoTests?: DeclaredNoTestInput[];
  /** `scope`: explicitly limit Go selection to the root module's `go test ./...` universe.
   * `crossLanguage` (#77): the repository states that every way its Go and JavaScript/TypeScript reach each
   * other without an import (an E2E spec calling the Go server, a Go test serving the JS build, a shared
   * schema) is declared in `inputs`. It lifts the mixed Go/JavaScript blocker, and JS/TS source files in the
   * dependency graph are no longer unknown Go runtime inputs. A reason is required: the plan shows it.
   * `tags` (#82): the build tag sets the repository's CI tests under, such as `[[], ["integration"]]`. Go is
   * analysed once per set, and a selected package runs once under each set that compiles its tests. */
  go?: { scope?: "root-module"; crossLanguage?: { because: string }; tags?: string[][] };
  /** Only the repository can tell us which settings are read exclusively by project code (#87). */
  django?: { projectSettings: Array<{ module: string; names: string[]; because: string }> };
  /** One package's default Vitest suite; paths are relative to the repository/package respectively. */
  vue?: { packageRoot: string; testConfig: string };
  /** Match the Maven lifecycle and profiles used by this repository's CI job. */
  maven?: { goal: "test" | "verify"; profiles?: string[] };
  /** How a computed `import(name)` selects tests. Absent (the default): every test that runs the load. With
   * "follow-path-literals" the repository states that its computed loads reach only files named by path
   * strings in its code, which the graph already follows as `path-literal` edges, so the load selects
   * nothing more (2026-11-10, payloadcms/payload's `dynamicImport` of test-named configs). */
  computedImports?: "follow-path-literals";
  /** Modules whose named export is an object built by spreading handler objects keyed by operation name,
   * which callers dispatch through by that name (dispatch-registry.ts). A test that reaches a changed
   * handler only through the registry is selected when its own code names one of that handler's
   * operations (2026-11-29, DentalPresence's D1 gateway `gatewayOperations`). */
  dispatchRegistries?: { module: string; export: string }[];
  /** Companion checks (src/planner/companion-checks.ts): "warn" (the default) reports a change that lacks the file
   * it normally needs; "off" does not look. `ignore` lists finding codes to leave out (issue #393). */
  companions?: { mode: "warn" | "off"; ignore: string[] };
  /** Who selects tests. Absent: the repository's own tool when it already narrows tests by change
   * (native-selection.ts), DiffCI otherwise. "diffci" makes DiffCI select even then; "repository" leaves
   * test selection to the repository whatever it runs. */
  testSelection?: "diffci" | "repository";
  configurationError?: string;
}

function readJsonFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    // Unreadable or malformed configuration is treated as absent rather than as an error. Getting
    // this wrong must not take down analysis of a repository that is otherwise fine; the cost of the
    // mistake is that the repository's own always-run policy silently does not apply, which is the
    // same position every repository was in before this existed.
    return undefined;
  }
}

function parseConfig(raw: unknown): DiffCiRepositoryConfig {
  if (raw === null || typeof raw !== "object") return {};
  const record = raw as Record<string, unknown>;
  const alwaysRunTests = Array.isArray(record.alwaysRunTests)
    ? record.alwaysRunTests.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : undefined;
  const go = record.go as Record<string, unknown> | undefined;
  const vue = record.vue as Record<string, unknown> | undefined;
  const maven = record.maven as Record<string, unknown> | undefined;
  const safePath = (value: unknown): value is string => typeof value === "string" && /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*)(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/.test(value) && !value.split("/").some(part => part === "." || part === "..");
  const django = record.django as Record<string, unknown> | undefined;
  const settings = django?.projectSettings;
  const validSettings = Array.isArray(settings) && settings.length > 0 && settings.every((entry) =>
    entry && safePath(entry.module) && /(?:^|\/)settings\.py$/.test(entry.module)
    && Array.isArray(entry.names) && entry.names.length > 0
    && entry.names.every((name: unknown) => typeof name === "string" && /^[A-Z][A-Z0-9_]*$/.test(name))
    && typeof entry.because === "string" && entry.because.trim().length > 0);
  const validVue = vue && (vue.packageRoot === "." || safePath(vue.packageRoot)) && safePath(vue.testConfig) && /^vitest\.config\.[cm]?[jt]s$/.test(vue.testConfig);
  const validMaven = maven && (maven.goal === "test" || maven.goal === "verify") && (maven.profiles === undefined || Array.isArray(maven.profiles) && maven.profiles.every((profile: unknown) => typeof profile === "string" && /^[A-Za-z0-9_.-]+$/.test(profile)));
  // Unlike a malformed file, a malformed `inputs` block is an error: dropping one entry would turn a
  // declared edge into a silent skip, so the analysis falls back instead (graph.ts, adapterBlockers).
  const globs = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0
    && value.every((entry) => typeof entry === "string" && entry.trim() !== "");
  // `exclusive` must be exactly true and carry a reason; `because` alone is accepted as a note.
  const exclusiveValid = (entry: Record<string, unknown>) => (entry.exclusive === undefined || entry.exclusive === true)
    && (entry.because === undefined || typeof entry.because === "string")
    && (entry.exclusive !== true || (typeof entry.because === "string" && entry.because.trim().length > 0));
  const inputs = record.inputs;
  const validInputs = Array.isArray(inputs) && inputs.every((entry: unknown) => entry !== null && typeof entry === "object"
    && globs((entry as Record<string, unknown>).files) && globs((entry as Record<string, unknown>).tests)
    && exclusiveValid(entry as Record<string, unknown>));
  // Malformed is an error, as for `inputs`. A reason is required: the declaration is a claim about the
  // repository that only it can make, so the plan shows it.
  const noTests = record.selectsNoTests;
  const validNoTests = Array.isArray(noTests) && noTests.length > 0 && noTests.every((entry: unknown) => entry !== null && typeof entry === "object"
    && globs((entry as Record<string, unknown>).files) && typeof (entry as Record<string, unknown>).because === "string"
    && ((entry as Record<string, unknown>).because as string).trim().length > 0);
  // Malformed is an error, as for `inputs`: a repository that wrote a declaration expects it to apply.
  const registries = record.dispatchRegistries;
  const validRegistries = Array.isArray(registries) && registries.length > 0 && registries.every((entry: unknown) => entry !== null && typeof entry === "object"
    && safePath((entry as Record<string, unknown>).module) && typeof (entry as Record<string, unknown>).export === "string"
    && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test((entry as Record<string, unknown>).export as string));
  // Malformed is an error, as for `inputs`: the declaration is a claim only the repository can make.
  const goCrossLanguage = go !== null && typeof go === "object" ? go.crossLanguage as Record<string, unknown> | undefined : undefined;
  const validGoCrossLanguage = goCrossLanguage !== null && typeof goCrossLanguage === "object" && !Array.isArray(goCrossLanguage)
    && Object.keys(goCrossLanguage).every((key) => key === "because")
    && typeof goCrossLanguage.because === "string" && goCrossLanguage.because.trim().length > 0;
  // Malformed is an error, as for `inputs`: a dropped tag set would leave its tests silently unselected.
  // Tag names follow GOFLAGS' accepted `-tags=` syntax (adapters/go.ts); a set's order does not matter.
  const goTags = go !== null && typeof go === "object" ? go.tags : undefined;
  const validGoTags = Array.isArray(goTags) && goTags.length > 0 && goTags.length <= 8
    && goTags.every((set: unknown) => Array.isArray(set) && set.every((tag: unknown) => typeof tag === "string" && /^[\p{L}\p{N}_.]+$/u.test(tag)) && new Set(set).size === set.length)
    && new Set(goTags.map((set: string[]) => [...set].sort().join(","))).size === goTags.length;
  const companions = record.companions as Record<string, unknown> | undefined;
  const validCompanions = companions !== null && typeof companions === "object" && !Array.isArray(companions)
    && (companions.mode === undefined || companions.mode === "warn" || companions.mode === "off")
    && (companions.ignore === undefined || Array.isArray(companions.ignore) && companions.ignore.every((code: unknown) => typeof code === "string"));
  return {
    ...(validCompanions && companions ? { companions: { mode: (companions.mode ?? "warn") as "warn" | "off", ignore: (companions.ignore as string[] | undefined) ?? [] } }
      : record.companions !== undefined ? { configurationError: 'Invalid companions: expected { "mode": "warn" | "off", "ignore": ["STALE_LOCKFILE"] }' } : {}),
    ...(record.testSelection === "diffci" || record.testSelection === "repository" ? { testSelection: record.testSelection }
      : record.testSelection !== undefined ? { configurationError: 'Invalid testSelection: expected "diffci" or "repository"' } : {}),
    ...(validNoTests ? { selectsNoTests: (noTests as DeclaredNoTestInput[]).map(({ files, because }) => ({ files: [...files], because: because.trim() })) }
      : noTests !== undefined ? { configurationError: "Invalid selectsNoTests: each entry needs a non-empty files glob list and a because reason" } : {}),
    ...(validRegistries ? { dispatchRegistries: (registries as { module: string; export: string }[]).map((entry) => ({ module: entry.module, export: entry.export })) }
      : registries !== undefined ? { configurationError: "Invalid dispatchRegistries: each entry needs a repository-relative module path and an export name" } : {}),
    ...(alwaysRunTests && alwaysRunTests.length > 0 ? { alwaysRunTests } : {}),
    ...(validInputs && inputs.length > 0
      ? { inputs: (inputs as DeclaredInput[]).map(({ files, tests, exclusive, because }) => ({ files: [...files], tests: [...tests],
        ...(exclusive ? { exclusive } : {}), ...(because !== undefined ? { because: because.trim() } : {}) })) }
      : inputs !== undefined && !validInputs ? { configurationError: "Invalid inputs: each entry needs non-empty files and tests glob lists, and an exclusive entry a because reason" } : {}),
    ...(go?.scope === "root-module" || validGoCrossLanguage || validGoTags ? { go: {
      ...(go?.scope === "root-module" ? { scope: "root-module" as const } : {}),
      ...(validGoCrossLanguage ? { crossLanguage: { because: ((go!.crossLanguage as Record<string, unknown>).because as string).trim() } } : {}),
      ...(validGoTags ? { tags: (goTags as string[][]).map((set) => [...set].sort()) } : {}),
    } } : {}),
    ...(go?.crossLanguage !== undefined && !validGoCrossLanguage ? { configurationError: 'Invalid go.crossLanguage: expected { "because": "<how Go and JavaScript reach each other, declared in inputs>" }' } : {}),
    ...(goTags !== undefined && !validGoTags ? { configurationError: 'Invalid go.tags: expected a list of distinct build tag sets, such as [[], ["integration"]]' } : {}),
    ...(validSettings ? { django: { projectSettings: settings.map(({ module, names, because }) => ({ module, names: [...names], because: because.trim() })) } }
      : record.django !== undefined ? { configurationError: "Invalid django.projectSettings: each entry needs a repository-relative settings.py module, uppercase names and a because reason" } : {}),
    ...(validVue ? { vue: { packageRoot: vue.packageRoot as string, testConfig: vue.testConfig as string } } : record.vue !== undefined ? { configurationError: "Invalid Vue package/suite scope" } : {}),
    ...(record.computedImports === "follow-path-literals" ? { computedImports: "follow-path-literals" as const }
      : record.computedImports !== undefined ? { configurationError: "Invalid computedImports: the only supported value is follow-path-literals" } : {}),
    ...(validMaven ? { maven: { goal: maven.goal as "test" | "verify", ...(maven.profiles ? { profiles: maven.profiles as string[] } : {}) } } : record.maven !== undefined ? { configurationError: "Invalid Maven lifecycle goal or profiles" } : {}),
  };
}

/**
 * Reads the repository's DiffCI configuration. `diffci.json` at the root wins over a `diffci` key in
 * `package.json`; a repository using both has stated a preference by creating the dedicated file.
 */
export function readRepositoryConfig(repoPath: string, packageJson?: Record<string, unknown>): DiffCiRepositoryConfig {
  const dedicated = readJsonFile(join(repoPath, "diffci.json"));
  if (dedicated) {
    const parsed = parseConfig(dedicated);
    if (parsed.alwaysRunTests || parsed.inputs || parsed.go || parsed.django || parsed.vue || parsed.maven || parsed.computedImports || parsed.dispatchRegistries || parsed.selectsNoTests || parsed.testSelection || parsed.companions || parsed.configurationError) return parsed;
  }
  const pkg = packageJson ?? readJsonFile(join(repoPath, "package.json"));
  return parseConfig(pkg?.diffci);
}
