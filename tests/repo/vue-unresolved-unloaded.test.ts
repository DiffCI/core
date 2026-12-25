// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildDependencyGraph, refineConfidenceForDelta, relevantScopedAdapterBlockers } from "../../src/repo/graph.js";

// vuejs/core's playground offers a project to download. The template's `main.js` imports `./App.vue`, which is
// written at download time and never committed; the site loads the template as text. No test loads any of it,
// but the missing component made every change the playground depends on run the whole suite.
const PLAYGROUND = "packages-private/playground";
const TEMPLATE = `${PLAYGROUND}/src/download/template/main.js`;
const DOWNLOAD = `${PLAYGROUND}/src/download/download.ts`;
const SOURCE = "packages/runtime-core/src/index.ts";
const OTHER = "packages/compiler/src/index.ts";
const REASON = `Unresolved Vue dependencies require full validation: ./App.vue from ${TEMPLATE}`;
const base: Record<string, string> = {
  "package.json": JSON.stringify({ name: "root", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "^4.0.0" } }),
  "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n  - 'packages-private/*'\n",
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", paths: { "@vue/*": ["./packages/*/src"], vue: ["./packages/runtime-core/src"] } } }),
  "vitest.config.ts": "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { setupFiles: 'scripts/setup.ts' } });\n",
  "scripts/setup.ts": "export {};\n",
  "packages/runtime-core/package.json": JSON.stringify({ name: "@vue/runtime-core", version: "3.5.0" }),
  [SOURCE]: "export const createApp = (_: unknown) => ({ mount() {} });\n",
  "packages/runtime-core/__tests__/app.spec.ts": "import { createApp } from '../src/index';\ntest('app', () => { createApp({}); });\n",
  "packages/compiler/package.json": JSON.stringify({ name: "@vue/compiler", version: "3.5.0" }),
  [OTHER]: "export const compile = 1;\n",
  [`${PLAYGROUND}/package.json`]: JSON.stringify({ name: "@vue/playground", private: true }),
  [`${PLAYGROUND}/src/main.ts`]: "import { compile } from '@vue/compiler';\nimport { download } from './download/download';\nvoid compile; void download;\n",
  [DOWNLOAD]: "import main from './template/main.js?raw';\nexport const download = main;\n",
  [TEMPLATE]: "import { createApp } from 'vue';\nimport App from './App.vue';\ncreateApp(App).mount('#app');\n",
};

async function analyze(extra: Record<string, string>, changed: string) {
  const dir = mkdtempSync(join(tmpdir(), "diffci-vue-unloaded-"));
  try {
    for (const [path, content] of Object.entries({ ...base, ...extra })) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), content); }
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    assert.ok(graph.unresolved.some((ref) => ref.importer === TEMPLATE && ref.specifier === "./App.vue"), "the missing import is still recorded");
    return { reasons: [...(graph.adapterBlockers ?? []), ...relevantScopedAdapterBlockers(graph, [changed]).map((item) => item.reason)], confidence: refineConfidenceForDelta(graph, [changed]) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a missing component in a file no test loads does not hold back other changes", async () => {
  for (const changed of [SOURCE, OTHER]) {
    const { reasons, confidence } = await analyze({}, changed);
    assert.deepEqual(reasons, [], changed);
    assert.notEqual(confidence, "UNSAFE", changed);
  }
});

test("a change that reaches the importing file is still unsafe", async () => {
  assert.equal((await analyze({}, DOWNLOAD)).confidence, "UNSAFE");
});

// Each of these leaves a test that can load the template, or makes that impossible to rule out.
for (const [label, extra] of Object.entries<Record<string, string>>({
  "a test loads the importing file": { [`${PLAYGROUND}/__tests__/download.spec.ts`]: "import { download } from '../src/download/download';\ntest('download', () => { expect(download).toBeTruthy(); });\n" },
  "a setup file loads it": { "scripts/setup.ts": `import "../${DOWNLOAD.replace(".ts", "")}";\n` },
  "the setup files cannot be read": { "vitest.config.ts": "import { defineConfig } from 'vitest/config';\nimport { files } from './scripts/files';\nexport default defineConfig({ test: { setupFiles: files } });\n", "scripts/files.ts": "export const files = [];\n" },
})) {
  test(`it still falls back when ${label}`, async () => {
    const { reasons, confidence } = await analyze(extra, OTHER);
    assert.deepEqual(reasons, [REASON]);
    assert.equal(confidence, "UNSAFE");
  });
}
