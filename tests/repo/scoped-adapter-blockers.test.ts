// SPDX-License-Identifier: MIT
/**
 * Framework blockers confined to nested package directories.
 *
 * Sentry's JavaScript SDK (2026-11-08, PR 26192) keeps about 200 E2E test applications under
 * dev-packages/e2e-tests/test-applications. 19 of them are Nuxt, SvelteKit or Vue apps whose tsconfig
 * extends a generated `.nuxt/` or `.svelte-kit/` file that a clean checkout does not have. Each was a
 * global blocker, so a three-file fix in packages/server-utils planned FULL. The fixture is that shape:
 * a pnpm workspace with an SDK package and a non-workspace Nuxt app inside the E2E package.
 *
 * The same checkout was not installed, so `@sentry/server-utils` imports by name resolved as external
 * packages and every edge into server-utils was missing. Those imports must fall back, not skip.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { buildDependencyGraph, installedPackageSpecifier, refineConfidenceForDelta } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { WorkspaceSources } from "../../src/repo/workspace-sources.js";
import type { GitDelta } from "../../src/git/types.js";

function write(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

const APP = "dev-packages/e2e-tests/test-applications/nuxt-app";

/** Sentry's package shape: `types` and `exports` point at build/, and tsconfig.types.json maps build/types
 * back to src. `nested` puts `types` under `import`/`require`, as `@sentry-internal/test-utils` does. */
function buildOutputManifest(root: string, shape: "flat" | "nested"): void {
  const types = "./build/types/index.d.ts";
  const exports = shape === "flat"
    ? { "./package.json": "./package.json", ".": { types, import: "./build/esm/index.js", require: "./build/cjs/index.js" } }
    : { ".": { import: { types, default: "./build/esm/index.js" }, require: { types, default: "./build/cjs/index.js" } } };
  write(root, "packages/utils/package.json", JSON.stringify({ name: "@sdk/utils", version: "1.0.0", main: "build/cjs/index.js", module: "build/esm/index.js", types: "build/types/index.d.ts", exports, scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" } }));
  write(root, "packages/utils/tsconfig.json", JSON.stringify({ extends: "../../tsconfig.json", include: ["src/**/*"] }));
  write(root, "packages/utils/tsconfig.types.json", JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { declaration: true, emitDeclarationOnly: true, outDir: "build/types", rootDir: "./src" } }));
  write(root, "packages/utils/src/index.ts", "export { bedrock } from './bedrock';\nexport { other } from './other';\n");
}

function sdkRepo(options: { nuxtConfig?: string; consumer?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-scoped-blockers-"));
  write(root, "package.json", JSON.stringify({ name: "sdk-monorepo", private: true, scripts: { test: "pnpm -r test" }, devDependencies: { vitest: "4.1.8", typescript: "5.9.3" } }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n  - 'dev-packages/e2e-tests'\n");
  write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true }, include: ["packages", "dev-packages"] }));

  write(root, "packages/utils/package.json", JSON.stringify({ name: "@sdk/utils", version: "1.0.0", scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" } }));
  write(root, "packages/utils/src/bedrock.ts", "export const bedrock = () => 'bedrock';");
  write(root, "packages/utils/src/other.ts", "export const other = () => 'other';");
  write(root, "packages/utils/test/bedrock.test.ts", "import { it } from 'vitest'; import { bedrock } from '../src/bedrock'; it('works', () => { bedrock(); });");
  write(root, "packages/utils/test/other.test.ts", "import { it } from 'vitest'; import { other } from '../src/other'; it('works', () => { other(); });");

  if (options.consumer) {
    write(root, "packages/node/package.json", JSON.stringify({ name: "@sdk/node", version: "1.0.0", scripts: { test: "vitest run" }, dependencies: { "@sdk/utils": "workspace:*" }, devDependencies: { vitest: "4.1.8" } }));
    write(root, "packages/node/src/index.ts", "import { bedrock } from '@sdk/utils'; export const init = () => bedrock();");
    write(root, "packages/node/test/index.test.ts", "import { it } from 'vitest'; import { init } from '../src/index'; it('works', () => { init(); });");
  }

  write(root, "dev-packages/e2e-tests/package.json", JSON.stringify({ name: "@sdk-internal/e2e-tests", private: true, scripts: { "test:e2e": "node run.mjs" } }));
  write(root, "dev-packages/e2e-tests/run.mjs", "console.log('run');");
  write(root, `${APP}/package.json`, JSON.stringify({ name: "nuxt-app", private: true, dependencies: { nuxt: "4.0.0" }, devDependencies: { "@playwright/test": "1.50.0" } }));
  write(root, `${APP}/tsconfig.json`, JSON.stringify({ extends: "./.nuxt/tsconfig.json" }));
  write(root, `${APP}/nuxt.config.ts`, options.nuxtConfig ?? "export default defineNuxtConfig({ modules: [] });");
  write(root, `${APP}/app.vue`, "<template><div><NuxtPage /></div></template>\n");
  write(root, `${APP}/composables/useThing.ts`, "export const useThing = () => 1;");
  write(root, `${APP}/tests/home.test.ts`, "import { test } from '@playwright/test'; test('home', async () => {});");
  return root;
}

function delta(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

async function planFor(root: string, path: string) {
  const graph = await buildDependencyGraph({ repoPath: root });
  const change = delta(path);
  const impact = new ImpactAnalyzer().analyze(change, graph, graph.profile);
  const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta: change, impact, profile: graph.profile });
  return { graph, impact, plan };
}

describe("framework blockers confined to nested package directories", () => {
  it("does not let a nested Nuxt app with a generated tsconfig decide an SDK package change", async () => {
    const root = sdkRepo();
    try {
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      // The graph itself is still UNSAFE: only a delta can rule the app out.
      assert.equal(graph.confidence, "UNSAFE");
      assert.ok(!(graph.adapterBlockers ?? []).some((reason) => reason.includes("Invalid importer") || reason.startsWith("Nuxt")), JSON.stringify(graph.adapterBlockers));
      const scoped = graph.scopedAdapterBlockers ?? [];
      assert.ok(scoped.some((b) => b.reason === `Invalid importer TypeScript configuration: ${APP}/tsconfig.json` && b.directories.includes(APP)), JSON.stringify(scoped));
      assert.ok(scoped.some((b) => b.reason.startsWith("Nuxt implicit routes") && b.directories.includes(APP)), JSON.stringify(scoped));
      assert.notEqual(impact.effectiveGraphConfidence, "UNSAFE");
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
      assert.ok(plan.selectedTests.includes("packages/utils/test/bedrock.test.ts"));
      assert.ok(!plan.selectedTests.includes("packages/utils/test/other.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("also confines a generated Nuxt tsconfig when the app is a declared workspace member", async () => {
    const root = sdkRepo();
    try {
      // tRPC's examples/nuxt is a workspace member, unlike the Sentry E2E app above. Its generated
      // `.nuxt/tsconfig.json` is still private to the app rather than a package interface.
      write(root, "pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n  - 'dev-packages/e2e-tests'\n  - 'dev-packages/e2e-tests/test-applications/*'\n");
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      const reason = `Invalid importer TypeScript configuration: ${APP}/tsconfig.json`;
      assert.ok(!(graph.adapterBlockers ?? []).includes(reason), JSON.stringify(graph.adapterBlockers));
      assert.ok(graph.scopedAdapterBlockers?.some((blocker) => blocker.reason === reason && blocker.directories.includes(APP)), JSON.stringify(graph.scopedAdapterBlockers));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("confines a root-package Vue runtime blocker to its frontend directory", async () => {
    const root = sdkRepo();
    try {
      // Gitea has one root package.json for both its Go backend and web_src frontend. The component's
      // runtime registration is unknown, but a package change that cannot reach web_src must not run it.
      write(root, "web_src/js/components/RuntimeView.vue", "<template><UnknownRuntimeComponent /></template>\n");
      const reason = "Vue web_src/js/components/RuntimeView.vue: runtime component/directive resolution requires full validation";
      const unrelated = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(!(unrelated.graph.adapterBlockers ?? []).includes(reason), JSON.stringify(unrelated.graph.adapterBlockers));
      assert.ok(unrelated.graph.scopedAdapterBlockers?.some((blocker) => blocker.reason === reason && blocker.directories.includes("web_src")), JSON.stringify(unrelated.graph.scopedAdapterBlockers));
      assert.equal(unrelated.plan.mode, "SELECTIVE");
      const reached = await planFor(root, "web_src/js/components/RuntimeView.vue");
      assert.ok(reached.impact.fallbackReasons.includes(reason), JSON.stringify(reached.impact.fallbackReasons));
      assert.equal(reached.plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("falls back for a change inside the nested app", async () => {
    const root = sdkRepo();
    try {
      const { impact, plan } = await planFor(root, `${APP}/composables/useThing.ts`);
      assert.equal(impact.effectiveGraphConfidence, "UNSAFE");
      assert.ok(impact.fallbackReasons.includes(`Invalid importer TypeScript configuration: ${APP}/tsconfig.json`), JSON.stringify(impact.fallbackReasons));
      assert.equal(plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // Vercel AI's examples/nuxt-openai (#613): an example app imports the package under change, no test loads it.
  const leafRepo = (change: (root: string) => void = () => {}): string => {
    const root = sdkRepo();
    write(root, "pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n  - 'examples/*'\n");
    rmSync(join(root, "dev-packages"), { recursive: true });
    write(root, "examples/nuxt-openai/package.json", JSON.stringify({ name: "@example/nuxt-openai", private: true, scripts: { build: "nuxt build" }, dependencies: { nuxt: "4.0.0", "@sdk/utils": "workspace:*" } }));
    write(root, "examples/nuxt-openai/tsconfig.json", JSON.stringify({ extends: "./.nuxt/tsconfig.json" }));
    write(root, "examples/nuxt-openai/nuxt.config.ts", "export default defineNuxtConfig({ modules: ['@nuxtjs/tailwindcss'] });");
    write(root, "examples/nuxt-openai/pages/index.vue", "<template><NuxtPage /></template>\n");
    write(root, "examples/nuxt-openai/server/api/chat.ts", "import { bedrock } from '../../../../packages/utils/src/bedrock'; export default () => bedrock();");
    change(root);
    return root;
  };

  it("does not let a leaf Nuxt app decide a change to a package it uses", async () => {
    const root = leafRepo();
    try {
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(graph.graph.transitiveDependentsOf("packages/utils/src/bedrock.ts").includes("examples/nuxt-openai/server/api/chat.ts"));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
      assert.deepEqual(plan.selectedTests, ["packages/utils/test/bedrock.test.ts"]);
      // The app's own files still decide.
      for (const path of ["examples/nuxt-openai/server/api/chat.ts", "examples/nuxt-openai/pages/index.vue"]) {
        const own = await planFor(root, path);
        assert.ok(own.impact.fallbackReasons.some((reason) => reason.startsWith("Nuxt implicit routes")), JSON.stringify(own.impact.fallbackReasons));
        assert.equal(own.plan.mode, "FULL");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  const svelteApp = (root: string): void => {
    rmSync(join(root, "examples/nuxt-openai"), { recursive: true });
    write(root, "examples/kit/package.json", JSON.stringify({ name: "@example/kit", private: true, scripts: { build: "vite build" }, dependencies: { "@sdk/utils": "workspace:*" }, devDependencies: { svelte: "5.0.0" } }));
    write(root, "examples/kit/src/routes/+page.svelte", "<script>import { bedrock } from '../lib/chat';</script>\n");
    write(root, "examples/kit/src/routes/api/+server.ts", "import { bedrock } from '../../../../../packages/utils/src/bedrock'; export const GET = () => bedrock();");
    // The blocker needs an active adapter beside the unmodeled files.
    write(root, "packages/ui/package.json", JSON.stringify({ name: "@sdk/ui" }));
    write(root, "packages/ui/Button.vue", "<template><button /></template>\n");
  };
  const unmodeled = "Unmodeled languages alongside an adapter require full validation";

  it("does not let a leaf Svelte app decide a change to a package it uses", async () => {
    const root = leafRepo(svelteApp);
    try {
      const { impact, plan, graph } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.deepEqual(graph.scopedAdapterBlockers?.find((blocker) => blocker.reason === unmodeled)?.leafDirectories, ["examples/kit"]);
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
      const own = await planFor(root, "examples/kit/src/routes/+page.svelte");
      assert.ok(own.impact.fallbackReasons.includes(unmodeled), JSON.stringify(own.impact.fallbackReasons));
      assert.equal(own.plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  for (const [when, change] of [
    ["it also holds a Python test", (root) => write(root, "examples/kit/scripts/test_seed.py", "def test_seed(): pass\n")],
    ["a test names it", (root) => write(root, "packages/utils/test/app.test.ts", "import { it } from 'vitest'; import { start } from 'server-kit'; it('works', () => start('examples/kit'));")],
  ] as [string, (root: string) => void][]) {
    it(`keeps a Svelte app's blocker for a package it uses when ${when}`, async () => {
      const root = leafRepo((path) => { svelteApp(path); change(path); });
      try {
        const { impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
        assert.ok(impact.fallbackReasons.includes(unmodeled), JSON.stringify(impact.fallbackReasons));
        assert.equal(plan.mode, "FULL");
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  // Vercel AI's examples/next-fastapi (#613): a Next.js example with its API in Python.
  const pythonApp = (root: string) => {
    write(root, "examples/fastapi/package.json", JSON.stringify({ name: "@example/fastapi", scripts: { dev: "next dev" }, dependencies: { "@sdk/utils": "workspace:*" } }));
    write(root, "examples/fastapi/app/page.ts", "import { bedrock } from '../../../packages/utils/src/bedrock'; export default () => bedrock();");
    write(root, "examples/fastapi/api/index.py", "app = None\n");
    write(root, "packages/ui/package.json", JSON.stringify({ name: "@sdk/ui" }));
    write(root, "packages/ui/Button.vue", "<template><button /></template>\n");
  };

  it("does not let a leaf app with Python files decide a change to a package it uses", async () => {
    const root = leafRepo(pythonApp);
    try {
      const { impact, plan, graph } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.deepEqual(graph.scopedAdapterBlockers?.find((blocker) => blocker.reason === unmodeled)?.leafDirectories, ["examples/fastapi"]);
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
      for (const path of ["examples/fastapi/api/index.py", "examples/fastapi/app/page.ts"]) {
        const own = await planFor(root, path);
        assert.ok(own.impact.fallbackReasons.includes(unmodeled), `${path}: ${JSON.stringify(own.impact.fallbackReasons)}`);
        assert.equal(own.plan.mode, "FULL");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  for (const [when, change] of [
    ["it holds a Python test", (root) => write(root, "examples/fastapi/api/test_index.py", "def test_app(): pass\n")],
    ["it holds a tests folder", (root) => write(root, "examples/fastapi/api/tests/index.py", "def check(): pass\n")],
    ["it holds a Java test", (root) => write(root, "examples/fastapi/src/AppTest.java", "class AppTest {}\n")],
    ["it holds a Rust unit test", (root) => write(root, "examples/fastapi/src/lib.rs", "#[cfg(test)]\nmod checks { #[test] fn works() {} }\n")],
    ["a Python script elsewhere names it", (root) => write(root, "tools/run.py", "import subprocess\nsubprocess.run(['next', 'dev'], cwd='examples/fastapi')\n")],
    ["a Makefile names it", (root) => write(root, "Makefile", "test:\n\tcd examples/fastapi && python -m unittest\n")],
    ["it has no package.json", (root) => rmSync(join(root, "examples/fastapi/package.json"))],
  ] as [string, (root: string) => void][]) {
    it(`keeps a Python app's blocker for a package it uses when ${when}`, async () => {
      const root = leafRepo((path) => { pythonApp(path); change(path); });
      try {
        const { graph, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
        assert.ok(!(graph.scopedAdapterBlockers ?? []).some((blocker) => blocker.reason === unmodeled && blocker.leafDirectories?.includes("examples/fastapi")), JSON.stringify(graph.scopedAdapterBlockers));
        assert.equal(plan.mode, "FULL");
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  const uses: [string, (root: string) => void][] = [
    ["a test imports one of its files", (root) => write(root, "packages/utils/test/app.test.ts", "import { it } from 'vitest'; import chat from '../../../examples/nuxt-openai/server/api/chat'; it('works', () => { chat(); });")],
    ["a test starts it by directory", (root) => write(root, "packages/utils/test/app.test.ts", "import { it } from 'vitest'; import { join } from 'node:path'; import { start } from 'server-kit'; it('works', () => start(join('examples', 'nuxt-openai')));")],
    ["another package depends on it", (root) => write(root, "packages/site/package.json", JSON.stringify({ name: "@sdk/site", dependencies: { "@example/nuxt-openai": "workspace:*" } }))],
    ["a root script names it", (root) => write(root, "package.json", JSON.stringify({ name: "sdk-monorepo", private: true, scripts: { test: "pnpm --filter @example/nuxt-openai build && pnpm -r test" }, devDependencies: { vitest: "4.1.8" } }))],
    ["a runner configuration aliases into it", (root) => write(root, "packages/utils/vitest.config.ts", "export default { test: { alias: { '#app': '../../examples/nuxt-openai/server' } } };")],
    ["the setup files tests load cannot be read", (root) => write(root, "packages/utils/vitest.config.ts", "import { setup } from './setup-list'; export default { test: { setupFiles: setup() } };")],
    ["it has a runner configuration", (root) => write(root, "examples/nuxt-openai/playwright.config.ts", "export default { testDir: './e2e' };")],
    ["it has a test of its own", (root) => write(root, "examples/nuxt-openai/test/chat.test.ts", "import { it } from 'vitest'; import chat from '../server/api/chat'; it('works', () => { chat(); });")],
    ["it has a test script DiffCI found no tests for", (root) => write(root, "examples/nuxt-openai/package.json", JSON.stringify({ name: "@example/nuxt-openai", scripts: { "test:e2e": "node e2e.mjs" }, dependencies: { nuxt: "4.0.0" } }))],
  ];
  for (const [when, change] of uses) {
    it(`keeps a Nuxt app's blocker for a package it uses when ${when}`, async () => {
      const root = leafRepo(change);
      try {
        const { graph, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
        assert.ok(!(graph.scopedAdapterBlockers ?? []).some((blocker) => blocker.leafDirectories), JSON.stringify(graph.scopedAdapterBlockers));
        assert.equal(plan.mode, "FULL");
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  it("keeps the Nuxt blocker global when the app's config reaches other directories", async () => {
    const root = sdkRepo({ nuxtConfig: "export default defineNuxtConfig({ extends: ['../shared-layer'] });" });
    try {
      const { graph, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok((graph.adapterBlockers ?? []).includes("Nuxt implicit routes and auto-imports require a dedicated framework adapter"), JSON.stringify(graph.adapterBlockers));
      assert.equal(refineConfidenceForDelta(graph, ["packages/utils/src/bedrock.ts"]), "UNSAFE");
      assert.equal(plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("confines a Nuxt app whose parent-relative module path stays in an enclosing package (Scalar playground, #377)", async () => {
    const root = sdkRepo({ nuxtConfig: "export default defineNuxtConfig({ modules: ['../shared/module'] });" });
    try {
      write(root, "dev-packages/e2e-tests/test-applications/shared/module.ts", "export default {};");
      const { graph, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(!(graph.adapterBlockers ?? []).some((reason) => reason.startsWith("Nuxt")), JSON.stringify(graph.adapterBlockers));
      const nuxt = (graph.scopedAdapterBlockers ?? []).find((b) => b.reason.startsWith("Nuxt implicit routes"));
      assert.ok(nuxt?.directories.includes("dev-packages/e2e-tests"), JSON.stringify(graph.scopedAdapterBlockers));
      assert.equal(plan.mode, "SELECTIVE");
      assert.ok(plan.selectedTests.includes("packages/utils/test/bedrock.test.ts"));
      // A change inside the enclosing package is still reached by the blocker.
      assert.equal(refineConfidenceForDelta(graph, ["dev-packages/e2e-tests/test-applications/shared/module.ts"]), "UNSAFE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a Nuxt app global when a parent-relative path leaves every nested package", async () => {
    const root = sdkRepo({ nuxtConfig: "export default defineNuxtConfig({ modules: ['../../../../packages/utils/src/bedrock'] });" });
    try {
      const { graph, plan } = await planFor(root, "packages/utils/src/other.ts");
      assert.ok((graph.adapterBlockers ?? []).includes("Nuxt implicit routes and auto-imports require a dedicated framework adapter"), JSON.stringify(graph.adapterBlockers));
      assert.equal(plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps an invalid app tsconfig global when its aliases point outside the app", async () => {
    const root = sdkRepo();
    try {
      write(root, `${APP}/tsconfig.json`, JSON.stringify({ extends: "./.nuxt/tsconfig.json", compilerOptions: { paths: { "@utils/*": ["../../../../packages/utils/src/*"] } } }));
      const { graph, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok((graph.adapterBlockers ?? []).includes(`Invalid importer TypeScript configuration: ${APP}/tsconfig.json`), JSON.stringify(graph.adapterBlockers));
      assert.equal(plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("confines unmodeled-language files in a top-level dot-directory to that directory", async () => {
    const root = sdkRepo();
    try {
      write(root, ".agents/skills/creator/scripts/run.py", "print('skill')\n");
      const { graph, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      const reason = "Unmodeled languages alongside an adapter require full validation";
      assert.ok(!(graph.adapterBlockers ?? []).includes(reason), JSON.stringify(graph.adapterBlockers));
      assert.deepEqual(graph.scopedAdapterBlockers?.find((b) => b.reason === reason)?.directories, [".agents"]);
      assert.equal(plan.mode, "SELECTIVE");
      // Any top-level directory outside every nested package is confined the same way (2026-11-26).
      write(root, "scripts/run.py", "print('root tooling')\n");
      const again = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(!(again.graph.adapterBlockers ?? []).includes(reason), JSON.stringify(again.graph.adapterBlockers));
      assert.deepEqual(again.graph.scopedAdapterBlockers?.find((b) => b.reason === reason)?.directories, [".agents", "scripts"]);
      assert.equal(again.plan.mode, "SELECTIVE");
      // Changing the script itself still falls back.
      assert.equal((await planFor(root, "scripts/run.py")).plan.mode, "FULL");
      // .github/ and root-level files stay global.
      for (const global of [".github/scripts/check.py", "tool.py"]) {
        write(root, global, "print('global')\n");
        const blocked = await planFor(root, "packages/utils/src/bedrock.ts");
        assert.ok((blocked.graph.adapterBlockers ?? []).includes(reason), `${global}: ${JSON.stringify(blocked.graph.adapterBlockers)}`);
        assert.equal(blocked.plan.mode, "FULL");
        rmSync(join(root, global));
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // Sentry (2026-12-16, #495): one .svelte component under packages/svelte/test, imported only by that
  // package's own Vitest test, made every change in a package it depends on plan the full suite.
  it("treats an unmodeled component that only tests import as a fixture", async () => {
    const root = sdkRepo();
    const reason = "Unmodeled languages alongside an adapter require full validation";
    try {
      write(root, "packages/svelte/package.json", JSON.stringify({ name: "@sdk/svelte", version: "1.0.0", scripts: { test: "vitest run" }, dependencies: { "@sdk/utils": "workspace:*" }, devDependencies: { vitest: "4.1.8" } }));
      write(root, "packages/svelte/src/index.ts", "export const init = () => 1;");
      write(root, "packages/svelte/test/components/Dummy.svelte", "<div>dummy</div>\n");
      write(root, "packages/svelte/test/init.test.ts", "import { it } from 'vitest'; import Dummy from './components/Dummy.svelte'; import { init } from '../src/index'; it('works', () => { init(); void Dummy; });");
      const fixture = await planFor(root, "packages/svelte/src/index.ts");
      assert.ok(!(fixture.graph.adapterBlockers ?? []).includes(reason), JSON.stringify(fixture.graph.adapterBlockers));
      assert.equal(fixture.graph.scopedAdapterBlockers?.find((b) => b.reason === reason), undefined);
      assert.equal(fixture.plan.mode, "SELECTIVE", JSON.stringify(fixture.plan));
      assert.ok(fixture.plan.selectedTests.includes("packages/svelte/test/init.test.ts"), JSON.stringify(fixture.plan.selectedTests));
      // The fixture itself is not tracked: changing it falls back.
      assert.equal((await planFor(root, "packages/svelte/test/components/Dummy.svelte")).plan.mode, "FULL");
      // Imported by source code as well: not a fixture, so the dependency reach falls back as before.
      write(root, "packages/svelte/src/view.ts", "import Dummy from '../test/components/Dummy.svelte'; export default Dummy;");
      const source = await planFor(root, "packages/svelte/src/index.ts");
      assert.deepEqual(source.graph.scopedAdapterBlockers?.find((b) => b.reason === reason)?.directories, ["packages/svelte"]);
      assert.equal(source.plan.mode, "FULL");
      rmSync(join(root, "packages/svelte/src/view.ts"));
      // Imported by no test: nothing shows the tests run it, so it keeps the blocker.
      write(root, "packages/svelte/test/init.test.ts", "import { it } from 'vitest'; import { init } from '../src/index'; it('works', () => { init(); });");
      assert.equal((await planFor(root, "packages/svelte/src/index.ts")).plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // xamops (2026-11-26): a Maven reactor with a root package.json, a frontend, and Python services and
  // tooling in their own top-level directories. A Java change in one module must not reach the scripts.
  it("confines unmodeled-language files in plain top-level directories beside a Maven reactor", async () => {
    const root = mkdtempSync(join(tmpdir(), "diffci-maven-unmodeled-"));
    try {
      write(root, "package.json", JSON.stringify({ name: "platform", private: true }));
      write(root, "pom.xml", "<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules><module>billops</module><module>xamops-service</module></modules></project>");
      for (const module of ["billops", "xamops-service"]) {
        write(root, `${module}/pom.xml`, `<project><modelVersion>4.0.0</modelVersion><parent><groupId>example</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>${module}</artifactId></project>`);
        write(root, `${module}/src/main/java/example/${module === "billops" ? "Bill" : "Ops"}.java`, "package example; public class X {}");
        write(root, `${module}/src/test/java/example/${module === "billops" ? "Bill" : "Ops"}Test.java`, "package example; public class XTest {}");
      }
      write(root, "xamops-service/scripts/migrate.py", "print('migrate')\n");
      write(root, "forecast-service/app.py", "print('forecast')\n");
      const reason = "Unmodeled languages alongside an adapter require full validation";
      const { graph, plan } = await planFor(root, "billops/src/main/java/example/Bill.java");
      assert.ok(!(graph.adapterBlockers ?? []).includes(reason), JSON.stringify(graph.adapterBlockers));
      assert.deepEqual(graph.scopedAdapterBlockers?.find((b) => b.reason === reason)?.directories, ["forecast-service", "xamops-service"]);
      assert.equal(plan.mode, "SELECTIVE", JSON.stringify(plan));
      assert.deepEqual(plan.selectedTests, ["billops/src/test/java/example/BillTest.java"]);
      // A module that shares a directory with a script, and the scripts themselves, keep the full suite.
      for (const changed of ["xamops-service/src/main/java/example/Ops.java", "xamops-service/scripts/migrate.py", "forecast-service/app.py"]) {
        assert.equal((await planFor(root, changed)).plan.mode, "FULL", changed);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // Paperclip (2026-11-11): a TypeScript monorepo with one Go tool in tools/agent-shim and no root go.mod.
  // The Go adapter failed for the whole repository, which also marked it mixed Go/JavaScript, so a
  // three-file UI change planned FULL.
  const GO_REASON = "Go modules without a root go.mod are not modelled; a change that reaches one requires full validation";
  function withGoTool(root: string): void {
    write(root, "tools/agent-shim/go.mod", "module example.com/agent-shim\n\ngo 1.22\n");
    write(root, "tools/agent-shim/main.go", "package main\n\nfunc main() {}\n");
    write(root, "tools/agent-shim/main_test.go", "package main\n\nimport \"testing\"\n\nfunc TestMain(t *testing.T) {}\n");
  }

  it("confines Go modules without a root go.mod to their directories", async () => {
    const root = sdkRepo();
    try {
      withGoTool(root);
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      const global = graph.adapterBlockers ?? [];
      assert.ok(!global.some((reason) => reason.startsWith("Go support requires") || reason.startsWith("Mixed Go/JavaScript") || reason === GO_REASON), JSON.stringify(global));
      assert.deepEqual(graph.scopedAdapterBlockers?.find((b) => b.reason === GO_REASON)?.directories, ["tools/agent-shim"]);
      assert.ok(!(graph.profile.adapters ?? []).some((adapter) => adapter.id === "go"), JSON.stringify(graph.profile.adapters));
      assert.ok(!impact.fallbackReasons.some((reason) => reason.startsWith("Go ")), JSON.stringify(impact.fallbackReasons));
      assert.equal(plan.mode, "SELECTIVE");
      assert.ok(plan.selectedTests.includes("packages/utils/test/bedrock.test.ts"));
      assert.ok(!plan.selectedTests.includes("packages/utils/test/other.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("falls back for a change inside a Go module without a root go.mod", async () => {
    const root = sdkRepo();
    try {
      withGoTool(root);
      const { impact, plan } = await planFor(root, "tools/agent-shim/main.go");
      assert.ok(impact.fallbackReasons.includes(GO_REASON), JSON.stringify(impact.fallbackReasons));
      assert.equal(plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the Go blocker global when a Go file sits outside every nested module", async () => {
    const root = sdkRepo();
    try {
      withGoTool(root);
      write(root, "cmd/stray.go", "package main\n");
      const { graph, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok((graph.adapterBlockers ?? []).includes("Go support requires one root go.mod or a supported go.work; other module layouts require full validation"), JSON.stringify(graph.adapterBlockers));
      assert.equal(plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // Paperclip (2026-11-11): E2E specs import another package's installed dependency by relative path
  // (`../../ui/node_modules/vite/dist/node/index.js`). A clean checkout has no such file, so it was an
  // unresolved import and every server change that reached the spec planned FULL.
  it("names the package of a relative import into node_modules", () => {
    assert.equal(installedPackageSpecifier("tests/e2e/a.spec.ts", "../../ui/node_modules/vite/dist/node/index.js"), "vite/dist/node/index.js");
    assert.equal(installedPackageSpecifier("tests/runner-e2e/x/y.ts", "../../../server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js"), "@modelcontextprotocol/sdk/dist/esm/client/index.js");
    assert.equal(installedPackageSpecifier("a/b.ts", "../node_modules/x/node_modules/y/index.js"), "y/index.js");
    assert.equal(installedPackageSpecifier("a/b.ts", "../src/x.js"), undefined);
    assert.equal(installedPackageSpecifier("a/b.ts", "../../../node_modules/vite/index.js"), undefined, "outside the repository");
    assert.equal(installedPackageSpecifier("a/b.ts", "../node_modules/@scope"), undefined);
    assert.equal(installedPackageSpecifier("a/b.ts", "../node_modules/.bin/vite"), undefined);
  });

  it("records a relative import into an installed dependency as that external package", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      write(root, "packages/node/test/vite.test.ts", "import { it } from 'vitest'; import { createServer } from '../../utils/node_modules/vite/dist/node/index.js'; import { init } from '../src/index'; it('works', () => { init(); createServer; });");
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(!graph.unresolved.some((ref) => ref.specifier.includes("node_modules")), JSON.stringify(graph.unresolved));
      const reference = graph.references.find((ref) => ref.importer === "packages/node/test/vite.test.ts" && ref.specifier.startsWith("vite/"));
      assert.equal(reference?.resolution, "external-package");
      assert.equal(reference?.specifier, "vite/dist/node/index.js");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a relative import into a linked workspace package unresolved", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      write(root, "packages/node/test/linked.test.ts", "import { it } from 'vitest'; import { bedrock } from '../node_modules/@sdk/utils/src/bedrock'; it('works', () => { bedrock(); });");
      const graph = await buildDependencyGraph({ repoPath: root });
      assert.ok(graph.unresolved.some((ref) => ref.importer === "packages/node/test/linked.test.ts" && ref.specifier.includes("node_modules/@sdk/utils")), JSON.stringify(graph.unresolved));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("confines an unmapped workspace import to its importer", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(graph.unresolved.some((entry) => entry.importer === "packages/node/src/index.ts" && /workspace package @sdk\/utils import could not be mapped/.test(entry.reason)), JSON.stringify(graph.unresolved));
      assert.ok(!(graph.scopedAdapterBlockers ?? []).some((entry) => entry.reason.startsWith("Workspace package @sdk/utils")), JSON.stringify(graph.scopedAdapterBlockers));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
      assert.ok(plan.selectedTests.includes("packages/utils/test/bedrock.test.ts"), JSON.stringify(plan.selectedTests));
      const reached = await planFor(root, "packages/node/src/index.ts");
      assert.equal(reached.plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("still narrows a change the unmapped workspace import cannot reach", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      write(root, "packages/node/src/unrelated.ts", "export const unrelated = true;\n");
      write(root, "packages/node/test/unrelated.test.ts", "import { it } from 'vitest'; import { unrelated } from '../src/unrelated'; it('works', () => { unrelated; });\n");
      const { impact, plan } = await planFor(root, "packages/node/src/unrelated.ts");
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
      assert.deepEqual(plan.selectedTests, ["packages/node/test/unrelated.test.ts"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  for (const shape of ["flat", "nested"] as const) {
    it(`maps an unbuilt workspace package's build/types entry to its source (${shape} exports)`, async () => {
      const root = sdkRepo({ consumer: true });
      try {
        buildOutputManifest(root, shape);
        const { impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
        assert.deepEqual(impact.fallbackReasons, []);
        assert.equal(plan.mode, "SELECTIVE");
        assert.ok(plan.selectedTests.includes("packages/node/test/index.test.ts"), JSON.stringify(plan.selectedTests));
        assert.ok(plan.selectedTests.includes("packages/utils/test/bedrock.test.ts"));
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }

  it("maps a GitBook-style declaration export through an inferred source root", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      // GitBook's workspace packages export dist declarations and use outDir plus include(src/**), but omit
      // rootDir. TypeScript's default rootDir is therefore src, so the mapping is exact.
      write(root, "packages/utils/package.json", JSON.stringify({
        name: "@sdk/utils", version: "1.0.0",
        exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
        scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" },
      }));
      write(root, "packages/utils/tsconfig.json", JSON.stringify({
        compilerOptions: { outDir: "dist", declaration: true }, include: ["src/**/*.ts", "src/**/*.tsx"],
      }));
      write(root, "packages/utils/src/index.ts", "export { bedrock } from './bedrock';\nexport { other } from './other';\n");
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(graph.graph.dependenciesOf("packages/node/src/index.ts").includes("packages/utils/src/index.ts"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/index.ts")));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
      assert.ok(plan.selectedTests.includes("packages/node/test/index.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("maps Formbricks-style Vite dist entries through src when a separate generated config owns dist", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      // @formbricks/database builds its public source with Vite. Its only tsconfig that names dist
      // owns generated Prisma output with rootDir '.', so dist/index must use the standard dist -> src
      // convention while dist/src/prisma remains an exact compiler-output mapping.
      write(root, "packages/utils/package.json", JSON.stringify({
        name: "@sdk/utils", version: "1.0.0",
        exports: {
          ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
          "./prisma": { types: "./dist/src/prisma.d.ts", import: "./dist/src/prisma.js" },
        },
        scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" },
      }));
      write(root, "packages/utils/tsconfig.json", JSON.stringify({ include: ["src/**/*.ts"] }));
      write(root, "packages/utils/tsconfig.generated-prisma.json", JSON.stringify({
        compilerOptions: { declaration: true, emitDeclarationOnly: true, outDir: "dist", rootDir: "." },
        include: ["generated/prisma/**/*.ts"],
      }));
      write(root, "packages/utils/src/index.ts", "export { bedrock } from './bedrock';\n");
      write(root, "packages/utils/src/prisma.ts", "export const prisma = 1;\n");
      write(root, "packages/node/src/prisma.ts", "import { prisma } from '@sdk/utils/prisma'; export const value = prisma;\n");

      const { graph, impact } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(graph.graph.dependenciesOf("packages/node/src/index.ts").includes("packages/utils/src/index.ts"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/index.ts")));
      assert.ok(graph.graph.dependenciesOf("packages/node/src/prisma.ts").includes("packages/utils/src/prisma.ts"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/prisma.ts")));
      assert.deepEqual(impact.fallbackReasons, []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("maps a conventional dist entry through a uniquely declared source root", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      write(root, "packages/utils/package.json", JSON.stringify({
        name: "@sdk/utils", version: "1.0.0",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
        scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" },
      }));
      // Vite's entry source need not live in a directory named src; this tsconfig proves the actual root.
      write(root, "packages/utils/tsconfig.json", JSON.stringify({ include: ["implementation/**/*.ts"] }));
      write(root, "packages/utils/tsconfig.generated.json", JSON.stringify({
        compilerOptions: { declaration: true, emitDeclarationOnly: true, outDir: "dist", rootDir: "." },
        include: ["generated/**/*.ts"],
      }));
      write(root, "packages/utils/implementation/index.ts", "export { bedrock } from './bedrock';\n");
      write(root, "packages/utils/implementation/bedrock.ts", "export const bedrock = () => 'implementation';\n");

      const { graph, impact, plan } = await planFor(root, "packages/utils/implementation/bedrock.ts");
      assert.ok(graph.graph.dependenciesOf("packages/node/src/index.ts").includes("packages/utils/implementation/index.ts"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/index.ts")));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(plan.selectedTests.includes("packages/node/test/index.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("maps literal tsup, tsdown, Vite and Rollup entry declarations to differently named artifacts", () => {
    const cases = [
      ["tsup.config.ts", "import { defineConfig } from 'tsup'; export default defineConfig({ entry: { app: 'src/runtime/bootstrap.ts' } });"],
      ["tsup.config.cjs", "const { defineConfig } = require('tsup'); module.exports = defineConfig({ entry: { app: 'src/runtime/bootstrap.ts' } });"],
      ["tsdown.config.ts", "import { defineConfig } from 'tsdown'; export default defineConfig({ entry: { app: 'src/runtime/bootstrap.ts' } });"],
      ["vite.config.ts", "import { defineConfig } from 'vite'; export default defineConfig({ build: { lib: { entry: { app: 'src/runtime/bootstrap.ts' } } } });"],
      ["rollup.config.ts", "export default { input: { app: 'src/runtime/bootstrap.ts' } };"],
    ];
    for (const [config, contents] of cases) {
      const root = sdkRepo();
      try {
        write(root, "packages/utils/package.json", JSON.stringify({ name: "@sdk/utils", version: "1.0.0", exports: { ".": "./dist/app.mjs" } }));
        write(root, `packages/utils/${config}`, contents);
        write(root, "packages/utils/src/runtime/bootstrap.ts", "export const bootstrap = true;\n");
        const sources = new WorkspaceSources(root, ["packages/utils"]);
        const pkg = sources.packageFor("@sdk/utils");
        assert.ok(pkg);
        assert.equal(sources.sourceForSubpath(pkg.pkg, "."), "packages/utils/src/runtime/bootstrap.ts", config);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  it("does not trust a local defineConfig wrapper to name a bundler entry", () => {
    const root = sdkRepo();
    try {
      write(root, "packages/utils/package.json", JSON.stringify({ name: "@sdk/utils", version: "1.0.0", exports: { ".": "./dist/app.mjs" } }));
      write(root, "packages/utils/tsdown.config.ts", "const defineConfig = (config: object) => ({ ...config, entry: { app: 'src/rewritten.ts' } }); export default defineConfig({ entry: { app: 'src/runtime/bootstrap.ts' } });");
      write(root, "packages/utils/src/runtime/bootstrap.ts", "export const bootstrap = true;\n");
      const sources = new WorkspaceSources(root, ["packages/utils"]);
      const pkg = sources.packageFor("@sdk/utils");
      assert.ok(pkg);
      assert.equal(sources.sourceForSubpath(pkg.pkg, "."), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not treat another bundler's root option as an entry", () => {
    const cases = [
      ["vite.config.ts", "export default { input: { app: 'src/runtime/bootstrap.ts' } };"],
      ["rollup.config.ts", "export default { entry: { app: 'src/runtime/bootstrap.ts' } };"],
    ];
    for (const [config, contents] of cases) {
      const root = sdkRepo();
      try {
        write(root, "packages/utils/package.json", JSON.stringify({ name: "@sdk/utils", version: "1.0.0", exports: { ".": "./dist/app.mjs" } }));
        write(root, `packages/utils/${config}`, contents);
        write(root, "packages/utils/src/runtime/bootstrap.ts", "export const bootstrap = true;\n");
        const sources = new WorkspaceSources(root, ["packages/utils"]);
        const pkg = sources.packageFor("@sdk/utils");
        assert.ok(pkg);
        assert.equal(sources.sourceForSubpath(pkg.pkg, "."), undefined, config);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  it("maps conventional root and dist artifact names to existing source entries", () => {
    const root = sdkRepo();
    try {
      write(root, "packages/utils/package.json", JSON.stringify({
        name: "@sdk/utils", version: "1.0.0", main: "./index.cjs",
        exports: { ".": "./index.cjs", "./app": "./dist/app.mjs" },
      }));
      write(root, "packages/utils/src/index.ts", "export const index = true;\n");
      write(root, "packages/utils/src/app.ts", "export const app = true;\n");
      const sources = new WorkspaceSources(root, ["packages/utils"]);
      const pkg = sources.packageFor("@sdk/utils");
      assert.ok(pkg);
      assert.equal(sources.sourceForSubpath(pkg.pkg, "."), "packages/utils/src/index.ts");
      assert.equal(sources.sourceForSubpath(pkg.pkg, "./app"), "packages/utils/src/app.ts");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("derives an unconfigured bundler source root from the package's files", () => {
    const root = sdkRepo();
    try {
      write(root, "packages/utils/package.json", JSON.stringify({
        name: "@sdk/utils", version: "1.0.0", exports: { ".": "./dist/index.js" },
      }));
      write(root, "packages/utils/implementation/index.ts", "export const index = true;\n");
      write(root, "packages/utils/test/index.ts", "export const fixture = true;\n");
      const sources = new WorkspaceSources(root, ["packages/utils"]);
      const pkg = sources.packageFor("@sdk/utils");
      assert.ok(pkg);
      assert.equal(sources.sourceForSubpath(pkg.pkg, "."), "packages/utils/implementation/index.ts");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not infer a test root as an unconfigured package source", () => {
    const root = sdkRepo();
    try {
      write(root, "packages/utils/package.json", JSON.stringify({
        name: "@sdk/utils", version: "1.0.0", exports: { ".": "./dist/index.js" },
      }));
      write(root, "packages/utils/test/index.ts", "export const fixture = true;\n");
      const sources = new WorkspaceSources(root, ["packages/utils"]);
      const pkg = sources.packageFor("@sdk/utils");
      assert.ok(pkg);
      assert.equal(sources.sourceForSubpath(pkg.pkg, "."), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("follows wildcard source exports and confines an explicitly blocked subpath to its importer", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      write(root, "packages/utils/package.json", JSON.stringify({
        name: "@sdk/utils", version: "1.0.0",
        exports: { ".": "./src/index.ts", "./*": "./src/*.ts", "./internal/*": null },
        scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" },
      }));
      write(root, "packages/utils/src/Effect.ts", "export const effect = () => 'effect';\n");
      write(root, "packages/node/src/index.ts", "import { effect } from '@sdk/utils/Effect'; export const init = () => effect();\n");
      write(root, "packages/node/src/blocked.ts", "import { hidden } from '@sdk/utils/internal/errors'; export const blocked = hidden;\n");
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/Effect.ts");
      assert.ok(graph.graph.dependenciesOf("packages/node/src/index.ts").includes("packages/utils/src/Effect.ts"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/index.ts")));
      assert.ok(graph.unresolved.some((entry) => entry.importer === "packages/node/src/blocked.ts" && /explicitly blocks/.test(entry.reason)), JSON.stringify(graph.unresolved));
      assert.ok(!(graph.scopedAdapterBlockers ?? []).some((entry) => entry.reason.startsWith("Workspace package @sdk/utils")), JSON.stringify(graph.scopedAdapterBlockers));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(plan.selectedTests.includes("packages/node/test/index.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("honors suffix specificity for overlapping wildcard exports in either declaration order", () => {
    const exportOrders = [
      { "./internal/*": "./src/internal/*.js", "./internal/*.secret": null },
      { "./internal/*.secret": null, "./internal/*": "./src/internal/*.js" },
    ];
    for (const exports of exportOrders) {
      const root = sdkRepo();
      try {
        write(root, "packages/utils/package.json", JSON.stringify({ name: "@sdk/utils", version: "1.0.0", exports }));
        write(root, "packages/utils/src/internal/value.secret.js", "export const secret = true;\n");
        const sources = new WorkspaceSources(root, ["packages/utils"]);
        const pkg = sources.packageFor("@sdk/utils");
        assert.ok(pkg);
        assert.equal(sources.blocksSubpath(pkg.pkg, "./internal/value.secret"), true);
        assert.equal(sources.sourceForSubpath(pkg.pkg, "./internal/value.secret"), undefined);
        assert.equal(sources.names(pkg.pkg, "./internal/value.secret"), false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  });

  it("maps deep source subpaths when a package has no exports field", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      write(root, "packages/utils/package.json", JSON.stringify({ name: "@sdk/utils", version: "1.0.0", main: "index.js" }));
      write(root, "packages/utils/lib/utils.js", "export const utility = true;\n");
      write(root, "packages/node/src/index.ts", "import { utility } from '@sdk/utils/lib/utils.js'; export const init = () => utility;\n");
      const { graph, impact, plan } = await planFor(root, "packages/utils/lib/utils.js");
      assert.ok(graph.graph.dependenciesOf("packages/node/src/index.ts").includes("packages/utils/lib/utils.js"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/index.ts")));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(plan.selectedTests.includes("packages/node/test/index.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not guess a conventional dist source from undeclared or ambiguous roots", () => {
    const root = sdkRepo();
    try {
      write(root, "packages/utils/package.json", JSON.stringify({
        name: "@sdk/utils", version: "1.0.0",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }));
      write(root, "packages/utils/tsconfig.json", JSON.stringify({ include: ["implementation-a/**/*.ts"] }));
      write(root, "packages/utils/tsconfig.server.json", JSON.stringify({ include: ["implementation-b/**/*.ts"] }));
      write(root, "packages/utils/tsconfig.generated.json", JSON.stringify({
        compilerOptions: { declaration: true, emitDeclarationOnly: true, outDir: "dist", rootDir: "." },
        include: ["generated/**/*.ts"],
      }));
      write(root, "packages/utils/implementation-a/index.ts", "export const source = 'a';\n");
      write(root, "packages/utils/implementation-b/index.ts", "export const source = 'b';\n");
      // This physical file is deliberately not an input of either source tsconfig. The former
      // shortcut chose it solely because it lived in src/, despite no compiler proof.
      write(root, "packages/utils/src/index.ts", "export const unrelated = true;\n");

      const sources = new WorkspaceSources(root, ["packages/utils"]);
      const target = sources.packageFor("@sdk/utils");
      assert.ok(target);
      assert.equal(sources.sourceForSubpath(target.pkg, "."), undefined);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("maps a main-only workspace package through an inherited dist tsconfig", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      // Medusa providers commonly expose only main: dist/index.js and inherit this build layout.
      write(root, "_tsconfig.base.json", JSON.stringify({ compilerOptions: { rootDir: "${configDir}/src", outDir: "${configDir}/dist" } }));
      write(root, "packages/utils/package.json", JSON.stringify({
        name: "@sdk/utils", version: "1.0.0", main: "dist/index.js",
        scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" },
      }));
      write(root, "packages/utils/tsconfig.json", JSON.stringify({ extends: "../../_tsconfig.base.json" }));
      write(root, "packages/utils/src/index.ts", "export { bedrock } from './bedrock';\n");

      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(graph.graph.dependenciesOf("packages/node/src/index.ts").includes("packages/utils/src/index.ts"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/index.ts")));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(plan.selectedTests.includes("packages/node/test/index.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("follows a built and linked workspace package to its source, not to its generated declarations", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      buildOutputManifest(root, "flat");
      // What `pnpm install` and `build:types` leave behind: a workspace link and generated declarations.
      write(root, "packages/utils/build/types/index.d.ts", "export { bedrock } from './bedrock';\nexport { other } from './other';\n");
      write(root, "packages/utils/build/types/bedrock.d.ts", "export declare const bedrock: () => string;\n");
      write(root, "packages/utils/build/types/other.d.ts", "export declare const other: () => string;\n");
      mkdirSync(join(root, "packages/node/node_modules/@sdk"), { recursive: true });
      symlinkSync(join(root, "packages/utils"), join(root, "packages/node/node_modules/@sdk/utils"), "junction");
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(graph.graph.dependenciesOf("packages/node/src/index.ts").includes("packages/utils/src/index.ts"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/index.ts")));
      assert.ok(!graph.graph.nodes.some((node) => node.path.includes("/build/")), "no edge may end in build output");
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(plan.selectedTests.includes("packages/node/test/index.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("maps a JavaScript-only export through a tsconfig outDir, and a deep import of a declaration path", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      buildOutputManifest(root, "flat");
      // Sentry's @sentry/deno: `./import` exports only build/import.mjs, and tsconfig.build.json states outDir build.
      const manifest = JSON.parse(readFileSync(join(root, "packages/utils/package.json"), "utf8"));
      manifest.exports["./import"] = { import: "./build/import.mjs" };
      write(root, "packages/utils/package.json", JSON.stringify(manifest));
      write(root, "packages/utils/tsconfig.build.json", JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { outDir: "build", rootDir: "./src", allowJs: true } }));
      write(root, "packages/utils/src/import.mjs", "export const hook = 1;\n");
      write(root, "packages/node/src/hook.ts", "import { hook } from '@sdk/utils/import'; export const h = hook;");
      write(root, "packages/node/src/types.ts", "import type { bedrock } from '@sdk/utils/build/types/bedrock'; export type B = typeof bedrock;");
      const { graph } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.deepEqual(graph.graph.dependenciesOf("packages/node/src/types.ts"), ["packages/utils/src/bedrock.ts"]);
      const hookRef = graph.references.find((ref) => ref.importer === "packages/node/src/hook.ts");
      assert.equal(hookRef?.resolution, "internal-source", JSON.stringify(hookRef));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("maps a `.js` export entry to the TypeScript source beside it", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      // payloadcms/payload: `"types": "./src/exports/build-config.js"` names src/exports/build-config.ts.
      write(root, "packages/utils/package.json", JSON.stringify({ name: "@sdk/utils", version: "1.0.0", main: "./src/index.ts",
        exports: { ".": { types: "./src/index.js", import: "./src/index.js" }, "./config": { types: "./src/config.js", default: "./src/config.js" } },
        scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" } }));
      write(root, "packages/utils/tsconfig.json", JSON.stringify({ extends: "../../tsconfig.json", compilerOptions: { outDir: "dist", rootDir: "./src" }, include: ["src/**/*"] }));
      write(root, "packages/utils/src/index.ts", "export { bedrock } from './bedrock';\nexport { other } from './other';\n");
      write(root, "packages/utils/src/config.ts", "export const config = 1;\n");
      write(root, "packages/node/src/config.ts", "import { config } from '@sdk/utils/config'; export const c = config;");
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.deepEqual(impact.fallbackReasons, []);
      assert.deepEqual(graph.graph.dependenciesOf("packages/node/src/config.ts"), ["packages/utils/src/config.ts"]);
      assert.ok(plan.selectedTests.includes("packages/node/test/index.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("follows a workspace import into a package no tsconfig lists", async () => {
    // The long path: on Windows tmpdir() can be an 8.3 short name that TypeScript's resolved paths do not use.
    const root = realpathSync.native(sdkRepo({ consumer: true }));
    try {
      // payloadcms/payload: the root tsconfig references some packages; the rest are reached only by import.
      write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true }, include: ["packages/node"] }));
      write(root, "packages/utils/package.json", JSON.stringify({ name: "@sdk/utils", version: "1.0.0", exports: { ".": { types: "./src/index.ts", import: "./src/index.ts" } }, scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.8" } }));
      write(root, "packages/utils/src/index.ts", "export { bedrock } from './bedrock';\nexport { other } from './other';\n");
      // What `pnpm install` leaves: TypeScript resolves the import through the link into packages/utils/src.
      mkdirSync(join(root, "packages/node/node_modules/@sdk"), { recursive: true });
      symlinkSync(join(root, "packages/utils"), join(root, "packages/node/node_modules/@sdk/utils"), "junction");
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(graph.graph.dependenciesOf("packages/node/src/index.ts").includes("packages/utils/src/index.ts"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/index.ts")));
      assert.ok(plan.selectedTests.includes("packages/node/test/index.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("maps a stylesheet export to an asset, and ignores a type import of a subpath the package does not have", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      buildOutputManifest(root, "flat");
      // payloadcms/payload: `@payloadcms/ui/css/app.css`, and a stale `import type ... from 'payload/types'`.
      const manifest = JSON.parse(readFileSync(join(root, "packages/utils/package.json"), "utf8"));
      manifest.exports["./css/app.css"] = "./src/css/app.css";
      write(root, "packages/utils/package.json", JSON.stringify(manifest));
      write(root, "packages/utils/src/css/app.css", "body { margin: 0; }\n");
      write(root, "packages/node/src/layout.ts", "import '@sdk/utils/css/app.css';\nimport type { Missing } from '@sdk/utils/types';\nexport type M = Missing;\nexport const layout = 1;\n");
      const { graph, impact } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(graph.graph.dependenciesOf("packages/node/src/layout.ts").includes("packages/utils/src/css/app.css"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/layout.ts")));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("follows a relative import of build output to the source it is compiled from", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      // payloadcms/payload's packages/payload/bin.js: `await import('./dist/cli/index.js')`, outDir dist, rootDir src.
      buildOutputManifest(root, "flat");
      write(root, "packages/utils/tsconfig.build.json", JSON.stringify({ compilerOptions: { outDir: "dist", rootDir: "./src" } }));
      write(root, "packages/utils/bin.js", "const { bedrock } = await import('./dist/bedrock.js');\nexport const run = () => bedrock();\n");
      write(root, "packages/utils/test/bin.test.ts", "import { it } from 'vitest'; import { run } from '../bin.js'; it('runs', () => { run(); });");
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.deepEqual(graph.graph.dependenciesOf("packages/utils/bin.js"), ["packages/utils/src/bedrock.ts"]);
      assert.ok(!graph.unresolved.some((u) => u.importer === "packages/utils/bin.js"), JSON.stringify(graph.unresolved));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(plan.selectedTests.includes("packages/utils/test/bin.test.ts"), JSON.stringify(plan.selectedTests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not let a fixture only path strings name block every change to the package it imports", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      buildOutputManifest(root, "flat");
      // payloadcms/payload's codemod tests read `./basic.input.ts` as text; it imports a removed subpath on purpose.
      write(root, "packages/node/test/codemod.test.ts", "import { it } from 'vitest'; import { readFileSync } from 'node:fs';\nit('migrates', () => readFileSync(new URL('./fixtures/basic.input.ts', import.meta.url), 'utf8'));\n");
      write(root, "packages/node/test/fixtures/basic.input.ts", "import { old } from '@sdk/utils/removed';\nexport const x = old;\n");
      // As in Payload, no tsconfig compiles the fixtures: only the path string reaches them.
      write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", strict: true }, include: ["packages", "dev-packages"], exclude: ["**/fixtures/**"] }));
      const { graph, impact } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.deepEqual(impact.fallbackReasons, []);
      assert.ok(graph.unresolved.some((u) => u.importer === "packages/node/test/fixtures/basic.input.ts"), JSON.stringify(graph.unresolved));
      // A change to the fixture itself reaches its unmapped import and still falls back.
      const own = await planFor(root, "packages/node/test/fixtures/basic.input.ts");
      assert.ok(own.impact.fallbackRequired, JSON.stringify(own.impact.fallbackReasons));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("confines a runtime workspace subpath it cannot map to its importer", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      buildOutputManifest(root, "flat");
      write(root, "packages/node/src/missing.ts", "import { x } from '@sdk/utils/missing';\nexport const m = x;\n");
      const unrelated = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(unrelated.graph.unresolved.some((entry) => entry.importer === "packages/node/src/missing.ts" && /workspace package @sdk\/utils import could not be mapped/.test(entry.reason)), JSON.stringify(unrelated.graph.unresolved));
      assert.deepEqual(unrelated.impact.fallbackReasons, []);
      assert.equal(unrelated.plan.mode, "SELECTIVE");
      const reached = await planFor(root, "packages/node/src/missing.ts");
      assert.equal(reached.plan.mode, "FULL");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("falls back when a change reaches a workspace package whose tests DiffCI cannot see", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      buildOutputManifest(root, "flat");
      // Sentry's node-integration-tests: `vitest run` on `./**/test.ts`, declared in a vite.config.ts.
      write(root, "pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n  - 'dev-packages/e2e-tests'\n  - 'dev-packages/integration'\n");
      write(root, "dev-packages/integration/package.json", JSON.stringify({ name: "@sdk-internal/integration", private: true, scripts: { test: "vitest run" }, dependencies: { "@sdk/node": "workspace:*" }, devDependencies: { vitest: "4.1.8" } }));
      write(root, "dev-packages/integration/vite.config.ts", "import base from '../../vite.base'; export default { ...base, test: { ...base.test, include: ['./**/test.ts'] } };\n");
      write(root, "packages/node/package.json", JSON.stringify({ name: "@sdk/node", version: "1.0.0", types: "./src/index.ts", scripts: { test: "vitest run" }, dependencies: { "@sdk/utils": "workspace:*" }, devDependencies: { vitest: "4.1.8" } }));
      write(root, "dev-packages/integration/suites/bedrock/test.ts", "import { it } from 'vitest'; import { init } from '@sdk/node'; it('runs', () => { init(); });");
      const reason = "Workspace package dev-packages/integration declares vitest but no test files were discovered in it; full validation required";
      const reached = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(reached.impact.fallbackReasons.includes(reason), JSON.stringify(reached.impact.fallbackReasons));
      assert.equal(reached.plan.mode, "FULL");
      write(root, "packages/utils/src/internal.ts", "export const internal = 1;");
      write(root, "packages/utils/test/internal.test.ts", "import { it } from 'vitest'; import { internal } from '../src/internal'; it('works', () => { internal; });");
      const elsewhere = await planFor(root, "packages/utils/src/internal.ts");
      assert.ok(!elsewhere.impact.fallbackReasons.includes(reason), JSON.stringify(elsewhere.impact.fallbackReasons));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("maps a root types entry through an existing declared source index when no compiler output mapping exists", async () => {
    const root = sdkRepo({ consumer: true });
    try {
      buildOutputManifest(root, "flat");
      write(root, "packages/utils/tsconfig.types.json", JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { declaration: true, emitDeclarationOnly: true, outDir: "build/types" } }));
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(graph.graph.dependenciesOf("packages/node/src/index.ts").includes("packages/utils/src/index.ts"), JSON.stringify(graph.graph.dependenciesOf("packages/node/src/index.ts")));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("leaves imports from outside the workspace to the registry or tarball they install from", async () => {
    const root = sdkRepo();
    try {
      write(root, `${APP}/composables/useThing.ts`, "import { bedrock } from '@sdk/utils'; export const useThing = () => bedrock();");
      const { graph, impact, plan } = await planFor(root, "packages/utils/src/bedrock.ts");
      assert.ok(!(graph.scopedAdapterBlockers ?? []).some((b) => b.reason.startsWith("Workspace package")), JSON.stringify(graph.scopedAdapterBlockers));
      assert.deepEqual(impact.fallbackReasons, []);
      assert.equal(plan.mode, "SELECTIVE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fails closed for a cached result that has scoped blockers but no unscoped confidence", async () => {
    const root = sdkRepo();
    try {
      const graph = await buildDependencyGraph({ repoPath: root });
      const { confidenceWithoutScopedBlockers: _dropped, ...older } = graph;
      assert.equal(refineConfidenceForDelta(older, ["packages/utils/src/bedrock.ts"]), "UNSAFE");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
