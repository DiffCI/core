// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DependencyGraphResult } from "../repo/types.js";

// 4: bounded computed loads have edges, and results carry runtimeTestSelection (2026-11-03).
// 5: inline type-only imports are type edges and vi.mock/jest.mock targets are edges (2026-11-04).
// 6: the profile's diffciConfig carries declared `inputs` (2026-11-05).
// 7: folded computed specifiers and root-absolute Vite globs have edges (2026-11-06).
// 8: Python projects have a graph, and the profile carries pythonSources/pythonTests (2026-11-06).
// 11: results carry export-level `bindings` (2026-11-10).
// 12: bindings mark computed loads that run when a module loads (2026-11-10).
// 13: tsd and tstyche scope type edges to their own files (typeTestGlobs) (2026-11-10).
// 14: path-literal edges from strings naming code files (2026-11-10).
// 15: registered Rust graph, target ownership and conservative runtime-input inventory (2026-11-15).
// 16: unresolved computed imports carry their containing workspace package for scoped impact selection.
// 17: profiles carry scoped helper-built Vitest project discovery and refined Vue/Nuxt blocker scopes.
// 18: Rust `reads` and `test-reads` edges; reader tests of test-only Rust files (2026-12-08).
// 19: Vitest typecheck over type-test files only keeps runtime selection on (2026-12-09).
// 20: Rust asset edges to out-of-package files named by literals; rustManifestDirectories, rustLockPackages (#463, #445).
// 21: a single-package repository's gitignored generated imports are owned by the root package (#481).
// 22: nested Cargo roots without a root Cargo.toml are confined scopes (#363, #377).
// 23: `spawn` edges to Node entry points tests run, and computed records for ones DiffCI cannot resolve (#363).
// 24: Zig adapter: build.zig modules and test steps; zigSources, zigAssets, zigTestTargets (#456).
// 25: Maven external parent resolution is machine-local and cannot reuse an older graph.
// 26: Django projects require full validation even when pytest discovers tests (#87).
// 27: Django settings and URL includes add Python import edges (#87).
// 28: installed Django apps own their template, static and fixture files (#87).
// 29: retain Django settings readers by project (#87).
// 30: `#[path]` modules in a nested Cargo workspace no longer block the repository when they read nothing.
// 31: a Rust climb from `current_exe()` that stays in the target directory reads no other crate.
// 32: Django test module discovery and advisory labels (#87).
// 33: `astro:content` imports have edges to the content config, and results carry contentLoads (#593).
// 34: Svelte and Astro script imports are edges, and only components DiffCI does not read add scoped blockers (#585).
// 35: Blood adapter: package-level sources and tests; bloodSources, bloodTestTargets.
// 36: workspace entries written without an extension are edges; unmapped workspace imports carry targetRoot.
// 37: scoped blockers carry leafDirectories, which only a change inside them reaches (#613).
// 38: Deno projects have a graph; the profile carries denoProject (#589).
// 39: SvelteKit aliases without the generated config, and edges from route components to what the router loads (#585).
// 40: components a configuration or a virtual module can add imports to block their package (#585).
// 41: MDX imports are edges (#585).
// 42: every Svelte and Astro component is a node, and the files its styles name are edges (#585).
// 43: leafDirectories also cover Svelte and Astro apps (#613).
// 44: leafDirectories cover apps holding any unmodeled language (#613).
// 45: Astro components with a script filled through `set:html` are read (#618).
// 46: a bounded computed load follows matching source outside every tsconfig, and TypeScript a `.js` name resolves to (#617).
// 47: mocks whose factory replaces the module mark their edge `replacedMock`.
// 48: Android source sets, resources, instrumented tests and variant tasks in Gradle builds (#586).
// 49: a module Jest or Vitest replaces has an edge to its file in a `__mocks__` folder (#617).
// 50: a Vite config whose plugins are known to leave test discovery alone is read (#610).
// 51: Gradle and Maven profiles name a file of each project, for removed sources.
// 52: literal folders that a Gradle `sourceSets` block adds are read (#623).
// 53: a folder that `sourceSets` names and the repository does not hold can count as empty (#623).
// 54: platform files include out-of-tree platforms and the names `haste.platforms` adds (#597).
// 55: a followed file with a syntax error is a node whose imports are unknown (#621).
//     An import of a package's own directory (`require("..")`) has an edge to that package's source.
// 56: `require.resolve` of a workspace package has an edge to that package's source (#625).
// 57: with both a Maven and a Gradle build, only the one CI runs is analyzed (jvmBuild).
// 58: a Gradle project depends on one whose test resources its `sourceSets` borrows, and more script plugins are read (#627).
export const GRAPH_CACHE_SCHEMA_VERSION = "58";

export interface GraphCacheKeyInputs {
  commitSha: string;
  tsconfigHash?: string;
  configHash?: string;
  diffciVersion?: string;
}

export interface CachedGraphResult extends DependencyGraphResult {
  cacheKey: string;
}

export function buildGraphCacheKey(inputs: GraphCacheKeyInputs): string {
  const payload = JSON.stringify({
    schema: GRAPH_CACHE_SCHEMA_VERSION,
    commit: inputs.commitSha,
    tsconfig: inputs.tsconfigHash ?? "",
    config: inputs.configHash ?? "",
    diffciVersion: inputs.diffciVersion ?? "0.6.0-phase6",
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function hashFileContents(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}

export class GraphCache {
  private readonly cacheDir: string;

  constructor(options: { cacheDir: string }) {
    this.cacheDir = resolve(options.cacheDir);
  }

  private ensureDir(): void {
    mkdirSync(this.cacheDir, { recursive: true });
  }

  private cachePath(key: string): string {
    return resolve(this.cacheDir, `${key}.json`);
  }

  load(key: string): DependencyGraphResult | undefined {
    const path = this.cachePath(key);
    if (!existsSync(path)) return undefined;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      return undefined;
    }

    let parsed: (DependencyGraphResult & { cacheSchemaVersion?: string; cacheKey?: string }) | undefined;
    try {
      parsed = JSON.parse(raw) as DependencyGraphResult & { cacheSchemaVersion?: string; cacheKey?: string };
    } catch {
      return undefined;
    }

    if (!parsed || parsed.cacheSchemaVersion !== GRAPH_CACHE_SCHEMA_VERSION || parsed.profile?.mavenExternalParents?.length) return undefined;
    if (typeof parsed.cacheKey === "string" && parsed.cacheKey !== key) return undefined;
    return parsed;
  }

  save(key: string, result: DependencyGraphResult): void {
    if (result.profile?.mavenExternalParents?.length) return;
    this.ensureDir();
    const payload = JSON.stringify({ ...result, cacheSchemaVersion: GRAPH_CACHE_SCHEMA_VERSION }, null, 2);
    writeFileSync(this.cachePath(key), payload);
  }

  invalidate(key: string): void {
    const path = this.cachePath(key);
    if (existsSync(path)) {
      // Intentional no-op delete to avoid accidental loss; callers can remove manually.
      writeFileSync(path, JSON.stringify({ invalidated: true }));
    }
  }
}
