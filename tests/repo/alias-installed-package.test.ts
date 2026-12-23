// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildDependencyGraph, refineConfidenceForDelta, relevantScopedAdapterBlockers } from "../../src/repo/graph.js";

// vuejs/core maps its own npm scope to its packages (`@vue/*` to `packages/*/src`). Its playground imports
// `@vue/repl`, which matches the pattern but is an npm package, so it was a missing repository module and every
// change the playground depends on ran the whole suite.
const APP = "packages-private/playground/src/App.vue";
const SOURCE = "packages/runtime-core/src/index.ts";
const component = (imports: string) => `<script setup lang="ts">\n${imports}\nimport { h } from "vue";\nvoid h;\n</script>\n<template><div /></template>\n`;
const base = (dependencies: Record<string, string> = { "@vue/repl": "^4.7.2" }): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "root", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^4.0.0" } }),
  "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n  - 'packages-private/*'\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "@vue/*": ["./packages/*/src"], vue: ["./packages/vue/src"] } } }),
  "packages/vue/package.json": JSON.stringify({ name: "vue", version: "3.5.0" }),
  "packages/vue/src/index.ts": "export * from '@vue/runtime-core';\n",
  "packages/runtime-core/package.json": JSON.stringify({ name: "@vue/runtime-core", version: "3.5.0" }),
  [SOURCE]: "export const h = 1;\n",
  "packages/runtime-core/__tests__/h.spec.ts": "import { h } from '../src/index';\ntest('h', () => { expect(h).toBe(1); });\n",
  "packages-private/playground/package.json": JSON.stringify({ name: "@vue/playground", private: true, dependencies: { vue: "workspace:*", ...dependencies } }),
  // The playground has a test, so what its component imports can matter to one.
  "packages-private/playground/__tests__/app.spec.ts": "import App from '../src/App.vue';\ntest('app', () => { expect(App).toBeTruthy(); });\n",
  [APP]: component('import { Repl } from "@vue/repl";\nimport Monaco from "@vue/repl/monaco-editor";\nvoid Repl; void Monaco;'),
});

async function analyze(files: Record<string, string>, installed = false) {
  const dir = mkdtempSync(join(tmpdir(), "diffci-alias-package-"));
  try {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
    if (installed) {
      // pnpm's layout: a store under the root node_modules, linked into the importing package.
      const store = join(dir, "node_modules/.pnpm/@vue+repl@4.7.2/node_modules/@vue/repl");
      const scope = join(dir, "packages-private/playground/node_modules/@vue");
      mkdirSync(store, { recursive: true }); mkdirSync(scope, { recursive: true });
      writeFileSync(join(store, "package.json"), JSON.stringify({ name: "@vue/repl", version: "4.7.2", exports: { ".": { types: "./index.d.ts" }, "./monaco-editor": { types: "./index.d.ts" } } }));
      writeFileSync(join(store, "index.d.ts"), "export declare const Repl: unknown;\ndeclare const editor: unknown;\nexport default editor;\n");
      symlinkSync(store, join(scope, "repl"), "junction");
    }
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    return { graph, reasons: [...(graph.adapterBlockers ?? []), ...relevantScopedAdapterBlockers(graph, [SOURCE]).map((item) => item.reason)], confidence: refineConfidenceForDelta(graph, [SOURCE]) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

for (const [label, installed] of [["installed", true], ["declared but not installed", false]] as const) {
  test(`an npm package under an aliased scope is external when ${label}`, async () => {
    const { graph, reasons, confidence } = await analyze(base(), installed);
    assert.deepEqual(graph.unresolved, []);
    assert.deepEqual(reasons, []);
    assert.notEqual(confidence, "UNSAFE");
    // Still recorded, so a change to the package itself finds its importer.
    assert.deepEqual(graph.references.filter((ref) => ref.importer === APP && ref.resolution === "external-package").map((ref) => ref.specifier).sort(), ["@vue/repl", "@vue/repl/monaco-editor"]);
    assert.ok(graph.graph.transitiveDependentsOf(SOURCE).includes(APP), "the playground still depends on the changed source");
  });
}

test("an undeclared, uninstalled package under the alias stays unresolved, and the reason names it", async () => {
  const { reasons, confidence } = await analyze(base({}));
  assert.deepEqual(reasons, [`Unresolved Vue dependencies require full validation: @vue/repl from ${APP}, @vue/repl/monaco-editor from ${APP}`]);
  assert.equal(confidence, "UNSAFE");
});

test("an alias whose target exists stays unresolved even when a package has the same name", async () => {
  // `packages/repl/src` is there, so a bundler loads it rather than the installed package.
  for (const installed of [true, false]) {
    const { graph } = await analyze({ ...base(), "packages/repl/src/README.txt": "not a module" }, installed);
    assert.ok(graph.unresolved.some((ref) => ref.importer === APP && ref.specifier === "@vue/repl"), `installed: ${installed}`);
  }
});

test("a missing repository component still falls back, listing at most three imports", async () => {
  const imports = ["A", "B", "C", "D"].map((name) => `import ${name} from "./${name}.vue";`).join("\n");
  const { reasons } = await analyze({ ...base(), [APP]: component(imports) });
  assert.deepEqual(reasons, [`Unresolved Vue dependencies require full validation: ./A.vue from ${APP}, ./B.vue from ${APP}, ./C.vue from ${APP} and 1 more`]);
});
